import { getAdmins, getOwner, getSubscribers, isBroadcastEnabled, recordBroadcastBatch, type SentMessageRef } from "./store";
import { telegramApi } from "./telegram";
import type { Env } from "./types";

export type { SentMessageRef };

export interface PendingEvent {
  url: string;
  title: string;
  isoDate: string;
  timeText: string;
  reminded: boolean;
  /** Eslatma yuborilgan bo'lsa, u aynan qaysi chatlarga (va qaysi xabar ID bilan) ketgani - e'lon saytdan o'chirilsa, shu xabarlarni o'chirish uchun. */
  sentTo?: SentMessageRef[];
  /** Saytdan oxirgi marta qachon qayta tekshirilgani (ms) - navbat bilan tekshirish uchun. */
  syncedAt?: number;
}

interface BroadcastResult {
  ownerSent: boolean;
  sentTo: SentMessageRef[];
}

/**
 * Har bir admin (asosiy ham, kichik ham) har doim eslatma oladi - bu shart-sharoitsiz.
 * Qo'shimcha ravishda, agar admin panelda "hammaga yuborish" yoqilgan bo'lsa, botga /start
 * bosgan har bir obunachiga ham xuddi shu xabar yuboriladi (adminlarga ikki marta ketmasligi
 * uchun ular ro'yxatdan chetlab o'tiladi). Bitta qabul qiluvchiga yubora olmaslik (masalan,
 * botni bloklagan bo'lsa) qolganlarga to'sqinlik qilmaydi - sendMessage o'zi xatoni ushlab,
 * null qaytaradi, xolos. `sentTo` - muvaffaqiyatli yetgan har bir xabarning chat+ID manzili
 * (e'lon keyinroq saytdan o'chirilsa, shu aniq xabarlarni o'chirish uchun kerak bo'ladi).
 * `ownerSent` - ASOSIY ADMIN'ga yuborilgan-yubormaganligi (shu asosda "reminded"/qayta
 * urinish holati aniqlanadi - u har doim mavjud va ishonchli bo'lgani uchun tanlangan).
 */
async function broadcastToAdminsAndSubscribers(
  env: Env,
  tg: ReturnType<typeof telegramApi>,
  text: string,
): Promise<BroadcastResult> {
  const [admins, ownerId] = await Promise.all([getAdmins(env), getOwner(env)]);
  let ownerSent = false;
  let ownerReached = false;
  const sentTo: SentMessageRef[] = [];

  for (const adminId of admins) {
    const messageId = await tg.sendMessage(adminId, text);
    if (messageId !== null) sentTo.push({ chatId: adminId, messageId });
    if (adminId === ownerId) {
      ownerSent = messageId !== null;
      ownerReached = true;
    }
  }
  // Egalik boshqa adminga o'tkazilgan bo'lsa ham, admins ro'yxatida egasi doim bo'lishi
  // kerak (store.ts shuni kafolatlaydi) - lekin xavfsizlik uchun, kutilmagan holatda
  // baribir alohida yetkazishga urinamiz.
  if (!ownerReached) {
    const messageId = await tg.sendMessage(ownerId, text);
    ownerSent = messageId !== null;
    if (messageId !== null) sentTo.push({ chatId: ownerId, messageId });
  }

  if (await isBroadcastEnabled(env)) {
    const subscribers = await getSubscribers(env);
    const adminSet = new Set(admins);
    for (const id of subscribers) {
      if (adminSet.has(id)) continue; // adminlarga alohida allaqachon yuborildi
      const messageId = await tg.sendMessage(id, text);
      if (messageId !== null) sentTo.push({ chatId: id, messageId });
    }
  }

  // Shu xabar bir nechta chatga ketdi - keyinroq asosiy admin o'z nusxasiga /delete
  // qo'llasa, qolgan barcha nusxalarini ham topib o'chira olishi uchun qayd etamiz.
  await recordBroadcastBatch(env, sentTo);

  return { ownerSent, sentTo };
}

const USER_AGENT = "Mozilla/5.0 (compatible; ZoomElonBot/1.0; +https://zoom-elon-bot.bek8896ok.workers.dev)";

const HTML_NAMED_ENTITIES: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  ndash: "–",
  mdash: "—",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  hellip: "…",
  ouml: "ö",
  Ouml: "Ö",
  uuml: "ü",
  Uuml: "Ü",
  ccedil: "ç",
  Ccedil: "Ç",
};

// HTMLRewriter matndagi entity'larni o'zi ochmaydi - "soat&nbsp;13:00" sana/soat qidiruvini buzardi.
function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_match, dec: string) => String.fromCodePoint(parseInt(dec, 10)))
    .replace(/&([a-z]+);/gi, (match, name: string) => HTML_NAMED_ENTITIES[name] ?? HTML_NAMED_ENTITIES[name.toLowerCase()] ?? match);
}

interface AnnouncementInfo {
  url: string | null;
  title: string;
  date: string;
  page: number;
}

// Eski e'lonlar keyingi sahifalarga surilib ketadi, tadbiri esa hali oldinda bo'lishi mumkin.
const LISTING_PAGES = 6;

async function fetchAnnouncementCards(env: Env): Promise<AnnouncementInfo[]> {
  const cards: AnnouncementInfo[] = [];
  for (let page = 1; page <= LISTING_PAGES; page++) {
    try {
      cards.push(...(await fetchAnnouncementPage(env, page)));
    } catch (error) {
      console.error("fetchAnnouncementPage failed", page, error);
    }
  }
  return cards;
}

function htmlToText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();
}

/**
 * Ro'yxatning bitta sahifasidagi barcha kartalar (~20 ta). HTMLRewriter bilan butun sahifani
 * tahlil qilish bepul tarifning hisoblash vaqti chegarasini yeb qo'yib, botni to'xtatib qo'ygan -
 * kartalar bir xil qolipda, shuning uchun har bir karta bo'lagi oddiy regex bilan o'qiladi.
 */
async function fetchAnnouncementPage(env: Env, page: number): Promise<AnnouncementInfo[]> {
  const pageUrl = new URL(env.ANNOUNCEMENTS_URL);
  pageUrl.searchParams.set("page", String(page));
  const res = await fetch(pageUrl.toString(), { headers: { "User-Agent": USER_AGENT } });
  if (!res.ok) return [];
  const html = await res.text();

  const anchors = [...html.matchAll(/<a\b[^>]*\bclass="news-card-link"[^>]*>/g)];
  const cards: AnnouncementInfo[] = [];
  for (let i = 0; i < anchors.length; i++) {
    const start = anchors[i].index ?? 0;
    const end = i + 1 < anchors.length ? (anchors[i + 1].index ?? html.length) : html.length;
    const block = html.slice(start, end);
    const href = anchors[i][0].match(/\bhref="([^"]*)"/)?.[1];
    const title = block.match(/<h3\b[^>]*class="news-card-title"[^>]*>([\s\S]*?)<\/h3>/)?.[1];
    const date = block.match(/<span\b[^>]*class="news-card-date"[^>]*>([\s\S]*?)<\/span>/)?.[1];
    if (!href || title === undefined) continue;
    cards.push({
      url: new URL(decodeHtmlEntities(href), env.ANNOUNCEMENTS_URL).toString(),
      title: htmlToText(title),
      date: htmlToText(date ?? ""),
      page,
    });
  }
  return cards;
}

// "gone" = aniq 404 (e'lon o'chirilgan); "error" = vaqtinchalik xato - uni hech qachon "o'chirilgan" yoki "ZOOM emas" deb talqin qilmang.
type ArticleFetch = { kind: "ok"; text: string } | { kind: "gone" } | { kind: "error" };

/** E'lonning o'z matni (div.blog-content) - tadbirning haqiqiy sana/soati shu yerda. Vaqtinchalik xatoda bir marta qayta uriniladi. */
async function fetchArticle(url: string): Promise<ArticleFetch> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetch(url, { headers: { "User-Agent": USER_AGENT } });
      if (res.status === 404) return { kind: "gone" };
      if (res.ok) {
        const html = await res.text();
        const marker = html.indexOf('class="blog-content"');
        if (marker === -1) throw new Error("blog-content not found");
        const divStart = html.lastIndexOf("<div", marker);
        // Butun sahifani emas, faqat e'lon matni boshlanadigan bo'lakni tahlil qilamiz - hisoblash vaqtini tejaydi.
        const fragment = html.slice(divStart === -1 ? marker : divStart, marker + 12000);

        let recording = false;
        let seen = 0;
        let text = "";

        const rewriter = new HTMLRewriter().on("div.blog-content", {
          element() {
            seen++;
            recording = seen === 1;
          },
          text(t) {
            if (recording) text += t.text;
            // Ko'p paragraf o'qishning hojati yo'q - sana odatda eng boshida keladi.
            if (recording && text.length > 1500) recording = false;
          },
        });

        await rewriter.transform(new Response(fragment)).text();
        const decoded = decodeHtmlEntities(text).trim();
        if (decoded) return { kind: "ok", text: decoded };
      }
    } catch (error) {
      console.error("fetchArticle failed", url, error);
    }
    if (attempt === 0) await new Promise((resolve) => setTimeout(resolve, 500));
  }
  return { kind: "error" };
}

interface EventDateInfo {
  isoDate: string; // YYYY-MM-DD
  timeText: string; // masalan "soat 09:00"
  confident: boolean; // sana ham, soat ham matnning o'zidan o'qildi (AI ishlatilmadi)
}

type AiDateInfo = Omit<EventDateInfo, "confident">;

const UZBEK_MONTHS: Record<string, number> = {
  yanvar: 1, fevral: 2, mart: 3, aprel: 4, may: 5, iyun: 6, iyul: 7,
  avgust: 8, sentabr: 9, sentyabr: 9, oktabr: 10, oktyabr: 10, noyabr: 11, dekabr: 12,
};

// Sana/soat e'lon boshida keladi; undan keyin "10.00.11" kabi ixtisoslik shifrlari bor (AI aynan ularni soat/sana deb o'qib adashgan).
const DATE_TIME_WINDOW = 400;

const MONTH_NAME_DATE = new RegExp(`(?<!\\d)(\\d{1,2})\\s*[-–]?\\s*(${Object.keys(UZBEK_MONTHS).join("|")})`, "gi");
const NUMERIC_DATE = /(?<![\d.])(\d{1,2})\.(\d{1,2})\.(20\d{2})(?!\d)/g;
const YEAR_MENTION = /(?<!\d)(20\d{2})\s*[-–]?\s*y/gi;
const TIME_PATTERNS = [
  /soat\s*(\d{1,2})\s*[:.]\s*(\d{2})(?!\d)/i,
  /soat\s*(\d{1,2})(?![\d:.])/i,
  /(?<![\d.:])(\d{1,2})\s*:\s*(\d{2})(?![\d.:])/,
];

function findEventTime(text: string): { hour: number; minute: number; index: number } | null {
  const window = text.slice(0, DATE_TIME_WINDOW);
  for (const pattern of TIME_PATTERNS) {
    const m = pattern.exec(window);
    if (!m) continue;
    const hour = parseInt(m[1], 10);
    const minute = m[2] === undefined ? 0 : parseInt(m[2], 10);
    if (hour <= 23 && minute <= 59) return { hour, minute, index: m.index };
  }
  return null;
}

function toIsoDate(year: number, month: number, day: number): string | null {
  const d = new Date(Date.UTC(year, month - 1, day));
  if (d.getUTCFullYear() !== year || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) return null;
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function inferYear(month: number, day: number): number {
  const today = tashkentDateString(0);
  const thisYear = parseInt(today.slice(0, 4), 10);
  const candidate = toIsoDate(thisYear, month, day);
  // Dekabrda e'lon qilingan yanvar tadbiri kelasi yilga tegishli.
  if (candidate && Date.parse(today) - Date.parse(candidate) > 180 * 24 * 60 * 60 * 1000) return thisYear + 1;
  return thisYear;
}

function findEventDate(text: string, timeIndex: number | null): string | null {
  const window = text.slice(0, DATE_TIME_WINDOW);
  const candidates: { day: number; month: number; year: number | null; index: number }[] = [];
  for (const m of window.matchAll(MONTH_NAME_DATE)) {
    candidates.push({ day: parseInt(m[1], 10), month: UZBEK_MONTHS[m[2].toLowerCase()], year: null, index: m.index ?? 0 });
  }
  for (const m of window.matchAll(NUMERIC_DATE)) {
    candidates.push({ day: parseInt(m[1], 10), month: parseInt(m[2], 10), year: parseInt(m[3], 10), index: m.index ?? 0 });
  }
  if (candidates.length === 0) return null;

  // Tadbir sanasi o'z soatining yonida turadi - matnda boshqa sana tilga olinsa ham shu tanlanadi.
  const anchor = timeIndex ?? 0;
  candidates.sort((a, b) => Math.abs(a.index - anchor) - Math.abs(b.index - anchor));
  const best = candidates[0];

  let year = best.year;
  if (year === null) {
    const years = [...window.matchAll(YEAR_MENTION)].map((m) => ({ year: parseInt(m[1], 10), index: m.index ?? 0 }));
    years.sort((a, b) => Math.abs(a.index - best.index) - Math.abs(b.index - best.index));
    year = years[0]?.year ?? inferYear(best.month, best.day);
  }
  return toIsoDate(year, best.month, best.day);
}

function formatTime(t: { hour: number; minute: number }): string {
  return `soat ${String(t.hour).padStart(2, "0")}:${String(t.minute).padStart(2, "0")}`;
}

/** Matn boshida qaysi oy nomi tilga olinganini topadi - AI qaytargan sanani tekshirish uchun. */
function mentionedMonth(articleText: string): number | null {
  const prefix = articleText.slice(0, DATE_TIME_WINDOW).toLowerCase();
  for (const [name, num] of Object.entries(UZBEK_MONTHS)) {
    if (prefix.includes(name)) return num;
  }
  return null;
}

async function extractEventDateInfoOnce(env: Env, articleText: string): Promise<AiDateInfo | null> {
  try {
    const systemPrompt =
      "Quyidagi e'lon matnidan tadbir (himoya/seminar/konferensiya) o'tkaziladigan ANIQ sana va soatni toping. " +
      'Javobni FAQAT ushbu qat\'iy formatda yozing: YYYY-MM-DD | soat HH:MM (masalan: 2026-09-09 | soat ' +
      "12:00). Boshqa hech narsa, izoh yoki qo'shimcha so'z yozmang. Agar matnda aniq sana yoki soat " +
      "topilmasa, faqat bitta so'z bilan javob bering: NOANIQ.";

    const result = (await env.AI.run(env.WORKERS_AI_MODEL as Parameters<Ai["run"]>[0], {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: articleText },
      ],
      temperature: 0,
    } as never)) as { response?: string };

    const answer = (result?.response ?? "").trim();
    if (!answer || answer.toUpperCase().includes("NOANIQ")) return null;

    const match = answer.match(/(\d{4})-(\d{2})-(\d{2})\s*\|\s*(.+)/);
    if (!match) return null;

    const isoDate = `${match[1]}-${match[2]}-${match[3]}`;
    const parsed = new Date(`${isoDate}T00:00:00Z`);
    if (Number.isNaN(parsed.getTime())) return null; // sun'iy/noto'g'ri sana chiqib ketmasin

    return { isoDate, timeText: match[4].trim() };
  } catch (error) {
    console.error("Event date extraction failed", error);
    return null;
  }
}

/**
 * Tadbirning haqiqiy sana/soati (e'lon joylangan sana emas). Avval matnning o'zidan aniq
 * o'qiladi - AI jonli tekshiruvda 36 e'londan 5 tasida soatni, ba'zilarida sanani ham xato
 * o'qigan. AI faqat matn odatiy shaklda bo'lmaganda zaxira sifatida (allowAi bo'lsa) ishlatiladi.
 */
async function extractEventDateInfo(env: Env, articleText: string, allowAi: boolean): Promise<EventDateInfo | null> {
  const time = findEventTime(articleText);
  const isoDate = findEventDate(articleText, time?.index ?? null);
  if (isoDate && time) return { isoDate, timeText: formatTime(time), confident: true };
  if (!allowAi) return null;

  const expectedMonth = mentionedMonth(articleText);
  for (let attempt = 0; attempt < 3; attempt++) {
    const info = await extractEventDateInfoOnce(env, articleText);
    if (!info) continue;
    if (!isoDate && expectedMonth !== null && parseInt(info.isoDate.slice(5, 7), 10) !== expectedMonth) {
      console.error("Month mismatch in AI date extraction, retrying", info.isoDate, "expected month", expectedMonth);
      continue;
    }
    return { isoDate: isoDate ?? info.isoDate, timeText: time ? formatTime(time) : info.timeText, confident: false };
  }

  if (isoDate) return { isoDate, timeText: "(soatini e'londan ko'ring)", confident: false };
  return null;
}

/** Toshkent vaqti (UTC+5, yozgi vaqtga o'tish yo'q) bo'yicha YYYY-MM-DD, offsetDays kun qo'shib/ayirib. */
function tashkentDateString(offsetDays: number): string {
  const ms = Date.now() + 5 * 60 * 60 * 1000 + offsetDays * 24 * 60 * 60 * 1000;
  const d = new Date(ms);
  const yyyy = d.getUTCFullYear();
  const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(d.getUTCDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

/** Toshkent vaqti bo'yicha hozirgi soat (0-23). */
function tashkentHour(): number {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).getUTCHours();
}

/** Toshkent vaqti bo'yicha hozirgi daqiqa (0-59). */
function tashkentMinute(): number {
  return new Date(Date.now() + 5 * 60 * 60 * 1000).getUTCMinutes();
}

/** "soat 14:00" kabi erkin matndan {hour, minute} ajratadi - topilmasa null (xavfsiz tomonda qoladi). */
function parseTimeOfDay(timeText: string): { hour: number; minute: number } | null {
  const match = timeText.match(/(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = parseInt(match[1], 10);
  const minute = parseInt(match[2], 10);
  if (Number.isNaN(hour) || Number.isNaN(minute) || hour > 23 || minute > 59) return null;
  return { hour, minute };
}

function sameSchedule(a: { isoDate: string; timeText: string }, b: { isoDate: string; timeText: string }): boolean {
  if (a.isoDate !== b.isoDate) return false;
  const ta = parseTimeOfDay(a.timeText);
  const tb = parseTimeOfDay(b.timeText);
  if (ta && tb) return ta.hour === tb.hour && ta.minute === tb.minute;
  return a.timeText === b.timeText;
}

const SEEN_KEY = "announcements:seen_urls";
const SEEN_CAP = 400; // 6 sahifadagi 120 karta doim sig'sin; cheksiz o'smasligi uchun eng eskilari chetlab tashlanadi
const PENDING_KEY = "announcements:pending";

async function getSeenUrls(env: Env): Promise<string[]> {
  const raw = await env.BOT_KV.get(SEEN_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as string[];
  } catch {
    return [];
  }
}

async function saveSeenUrls(env: Env, urls: string[]): Promise<void> {
  const capped = urls.length > SEEN_CAP ? urls.slice(urls.length - SEEN_CAP) : urls;
  await env.BOT_KV.put(SEEN_KEY, JSON.stringify(capped));
}

export async function getPending(env: Env): Promise<PendingEvent[]> {
  const raw = await env.BOT_KV.get(PENDING_KEY);
  if (!raw) return [];
  try {
    return JSON.parse(raw) as PendingEvent[];
  } catch {
    return [];
  }
}

async function savePending(env: Env, list: PendingEvent[]): Promise<void> {
  await env.BOT_KV.put(PENDING_KEY, JSON.stringify(list));
}

/**
 * Yangi (yoki eski, farqi yo'q) admin /start bosganda unga "xabarsiz qolmasin" deb ko'rsatiladigan
 * tadbirlar - bu BUTUN kutilayotgan ro'yxat emas, faqat ikkitasi: (1) ERTAGA bo'ladigan tadbir
 * (bo'lsa), va (2) BUGUN bo'ladigan tadbir - lekin faqat uning vaqti hali o'tmagan bo'lsa (agar
 * bugungi tadbir soati allaqachon o'tib ketgan bo'lsa, uni ko'rsatishning hojati yo'q - bu
 * o'quvchini chalg'itadi, xolos). Vaqtni parse qilib bo'lmasa - xavfsiz tomondan xato qilib,
 * baribir ko'rsatamiz (yo'qotib qo'yishdan ko'ra ortiqcha ko'rsatish yaxshiroq).
 */
export async function getStartCatchUp(env: Env): Promise<PendingEvent[]> {
  const pending = await getPending(env);
  const today = tashkentDateString(0);
  const tomorrow = tashkentDateString(1);
  const nowHour = tashkentHour();
  const nowMinute = tashkentMinute();

  return pending.filter((ev) => {
    if (ev.isoDate === tomorrow) return true;
    if (ev.isoDate === today) {
      const t = parseTimeOfDay(ev.timeText);
      if (!t) return true; // vaqtni bilmaymiz - xavfsiz tomonda, ko'rsatamiz
      return t.hour > nowHour || (t.hour === nowHour && t.minute > nowMinute);
    }
    return false;
  });
}

/** Bir tadbirni xabar matniga formatlaydi - /start orqali tezkor xabardor qilishda ham, oddiy eslatmada ham ishlatiladi. */
export function formatEventLine(ev: PendingEvent): string {
  return `${ev.title}\n🗓 ${ev.isoDate}, ${ev.timeText}\n🔗 ${ev.url}`;
}

// Bepul tarif chegaralari (50 tashqi so'rov, qisqa hisoblash vaqti) ichida qolish uchun.
const NEW_CARDS_PER_RUN = 10;

/**
 * Ro'yxatning birinchi LISTING_PAGES sahifasini skanerlaydi va hali ko'rilmagan har bir e'lonni
 * tekshiradi. ZOOM haqida bo'lgan har bir yangi e'lon "kutilayotgan eslatmalar" ro'yxatiga
 * qo'shiladi.
 */
async function pollForNewAnnouncements(env: Env): Promise<void> {
  const cards = await fetchAnnouncementCards(env);
  if (cards.length === 0) return;

  const seen = await getSeenUrls(env);
  const seenSet = new Set(seen);

  // Sahifalar o'qilayotganda yangi e'lon chiqsa, bitta karta ikki sahifada ko'rinishi mumkin.
  const newCards: (AnnouncementInfo & { url: string })[] = [];
  const queued = new Set<string>();
  for (const card of cards) {
    if (!card.url || seenSet.has(card.url) || queued.has(card.url)) continue;
    queued.add(card.url);
    newCards.push({ ...card, url: card.url });
  }
  if (newCards.length === 0) return;

  // Bir ishga tushishda eng yangi NEW_CARDS_PER_RUN tasi; qolganlari "ko'rilmagan" bo'lib qoladi va keyingi soatda olinadi.
  newCards.splice(NEW_CARDS_PER_RUN);

  // Ro'yxatda eng yangisi tepada turadi - eskisidan yangisiga qarab ishlov beramiz, shunda
  // bir nechta yangi e'lon bo'lsa xabarlar xronologik tartibda ketadi.
  newCards.reverse();

  const pending = await getPending(env);
  const pendingUrls = new Set(pending.map((p) => p.url));
  const tg = telegramApi(env.TELEGRAM_BOT_TOKEN);
  const today = tashkentDateString(0);

  for (const card of newCards) {
    if (pendingUrls.has(card.url)) {
      seen.push(card.url); // xavfsizlik uchun - ikki marta rejalashtirilmasin
      continue;
    }

    try {
      const article = await fetchArticle(card.url);
      // O'qib bo'lmadi - "ko'rilgan" deb belgilamaymiz, keyingi soatda qayta urinib ko'riladi.
      if (article.kind !== "ok") continue;

      seen.push(card.url);

      const mentionsZoom = /zoom/i.test(card.title) || /zoom/i.test(article.text);
      if (!mentionsZoom) continue; // faqat ZOOM orqali o'tkaziladigan e'lonlar kerak

      const eventInfo = await extractEventDateInfo(env, article.text, true);

      // AI taxmini o'tgan sanani bersa - bu deyarli har doim xato o'qish; jimgina tashlab yubormaymiz.
      if (!eventInfo || (!eventInfo.confident && eventInfo.isoDate < today)) {
        // Eski sahifalardagi e'lonlar haqida bunday ogohlantirish yuborish ortiqcha shovqin bo'lardi.
        if (card.page === 1) {
          await broadcastToAdminsAndSubscribers(
            env,
            tg,
            `📢 Yangi ZOOM e'lon (aniq sanasini avtomatik topib bo'lmadi):\n\n${card.title}\n📅 E'lon joylangan sana: ${card.date}\n🔗 ${card.url}`,
          );
        }
        continue;
      }

      pending.push({ url: card.url, title: card.title, isoDate: eventInfo.isoDate, timeText: eventInfo.timeText, reminded: false });
      pendingUrls.add(card.url);
    } catch (error) {
      // Bitta kartadagi kutilmagan xato qolgan barcha kartalarni tekshirishni to'xtatib
      // qo'ymasin - shu kartani o'tkazib yuboramiz, "ko'rilgan" deb belgilamaymiz.
      console.error("Failed to process announcement card", card.url, error);
    }
  }

  await saveSeenUrls(env, seen);
  await savePending(env, pending);
}

/**
 * Saytdan o'chirilgan e'lon haqida allaqachon yuborilgan eslatmani har bir qabul qiluvchidan
 * o'chiradi. Telegram faqat 48 soatgacha o'chirishga ruxsat beradi - o'chmagan chatga (yoki
 * sentTo saqlanmagan eski yozuvda - hammaga) matn orqali tuzatish yuboriladi.
 */
async function retractRemovedEvent(env: Env, tg: ReturnType<typeof telegramApi>, ev: PendingEvent): Promise<void> {
  if (ev.sentTo && ev.sentTo.length > 0) {
    for (const ref of ev.sentTo) {
      const deleted = await tg.deleteMessage(ref.chatId, ref.messageId);
      if (!deleted) {
        await tg.sendMessage(ref.chatId, `❌ E'lon bekor qilindi yoki saytdan olib tashlandi:\n\n${ev.title}\n🗓 ${ev.isoDate}, ${ev.timeText}`);
      }
    }
    return;
  }
  await broadcastToAdminsAndSubscribers(
    env,
    tg,
    `❌ E'lon bekor qilindi yoki saytdan olib tashlandi (ilgari eslatma yuborilgan edi):\n\n${ev.title}\n🗓 ${ev.isoDate}, ${ev.timeText}`,
  );
}

// Bepul tarifda bitta ishga tushishda 50 ta tashqi so'rov chegarasi bor - eslatmalar yuborishga ham joy qolsin.
const SYNC_CAP = 15;
const SYNC_NEAREST = 7;

/**
 * Sayt e'lonni joylagandan keyin ham uni o'chirishi yoki sana/soatini o'zgartirishi mumkin -
 * bot birinchi o'qigan ma'lumotga yopishib qolmasligi uchun har soatda eng yaqin tadbirlar
 * saytdan qayta o'qiladi. Faqat matndan ANIQ o'qilgan natija hisobga olinadi: AI taxmini har
 * soatda o'zgarib, tadbirni noto'g'ri kunga surib (yoki "o'tib ketgan" deb) yo'qotib qo'yishi
 * mumkin edi. Eslatmasi yuborilgan tadbirning sanasi/soati o'zgarsa - eski xabar o'chiriladi
 * va to'g'ri vaqtda yangisi yuboriladi.
 */
async function syncPendingWithSite(env: Env): Promise<void> {
  const pending = await getPending(env);
  if (pending.length === 0) return;

  const tg = telegramApi(env.TELEGRAM_BOT_TOKEN);
  const today = tashkentDateString(0);
  // Eng yaqinlari har safar; qolgan joylar eng uzoq tekshirilmaganlarga - aks holda uzoqdagi tadbir
  // sanasi yaqinroqqa ko'chirilsa (jonli holat: 25-dek -> 21-dek), bot buni hech qachon sezmasdi.
  const upcoming = pending.filter((ev) => ev.isoDate >= today).sort((a, b) => a.isoDate.localeCompare(b.isoDate));
  const nearest = upcoming.slice(0, SYNC_NEAREST);
  const stalest = upcoming
    .slice(SYNC_NEAREST)
    .sort((a, b) => (a.syncedAt ?? 0) - (b.syncedAt ?? 0))
    .slice(0, SYNC_CAP - nearest.length);
  const toCheck = new Set([...nearest, ...stalest]);

  const remaining: PendingEvent[] = [];
  let changed = false;

  for (const ev of pending) {
    if (!toCheck.has(ev)) {
      remaining.push(ev);
      continue;
    }

    const article = await fetchArticle(ev.url);
    ev.syncedAt = Date.now();
    changed = true;

    if (article.kind === "gone") {
      changed = true;
      if (ev.reminded) await retractRemovedEvent(env, tg, ev);
      continue; // ro'yxatdan olib tashlanadi
    }

    if (article.kind === "ok") {
      const fresh = await extractEventDateInfo(env, article.text, false);
      if (fresh && !sameSchedule(fresh, ev)) {
        console.error("Event schedule changed on site", ev.url, `${ev.isoDate} ${ev.timeText}`, "->", `${fresh.isoDate} ${fresh.timeText}`);
        if (ev.reminded && ev.sentTo) {
          for (const ref of ev.sentTo) await tg.deleteMessage(ref.chatId, ref.messageId);
        }
        ev.isoDate = fresh.isoDate;
        ev.timeText = fresh.timeText;
        ev.reminded = false;
        delete ev.sentTo;
        changed = true;
      }
    }

    remaining.push(ev);
  }

  if (changed) await savePending(env, remaining);
}

/**
 * Kutilayotgan tadbirlarni ko'rib chiqadi. Tadbir ERTAGA bo'ladigan bo'lsa, aynan soat
 * 17:00da (Toshkent vaqti) eslatma yuboriladi - yarim kechada emas. (17:00 aniq soati
 * o'tkazib yuborilsa - masalan worker vaqtincha ishlamay qolsa - >=17 shart tufayli keyingi
 * soatlik tekshiruvlarda baribir ushlab qoladi, mangu unutilib qolmaydi.) Agar e'lon tadbir
 * kuniyoq joylangan bo'lsa (isoDate === bugun) - kutish vaqt qoldirmaydi, darhol yuboriladi.
 */
async function sendDueReminders(env: Env): Promise<void> {
  const pending = await getPending(env);
  if (pending.length === 0) return;

  const today = tashkentDateString(0);
  const tomorrow = tashkentDateString(1);
  const hour = tashkentHour();
  const minute = tashkentMinute();

  const tg = telegramApi(env.TELEGRAM_BOT_TOKEN);

  let changed = false;
  const remaining: PendingEvent[] = [];

  for (const ev of pending) {
    // Tadbir sanasi allaqachon o'tib ketgan bo'lsa - ro'yxatdan olib tashlaymiz.
    if (ev.isoDate < today) {
      changed = true;
      continue;
    }

    const isToday = ev.isoDate === today;
    const isTomorrowAfter17 = ev.isoDate === tomorrow && hour >= 17;

    // Bugungi tadbirning vaqti o'tib bo'lgan bo'lsa (bot to'xtab qolgan paytda), kechikkan "BUGUN" eslatmasi faqat chalg'itadi.
    const t = isToday ? parseTimeOfDay(ev.timeText) : null;
    const alreadyStarted = t !== null && (t.hour < hour || (t.hour === hour && t.minute <= minute));

    if (!ev.reminded && !alreadyStarted && (isToday || isTomorrowAfter17)) {
      const label = isToday ? "BUGUN" : "ertaga";
      // Faqat xabar HAQIQATAN yuborilgan bo'lsagina "reminded" deb belgilaymiz - aks holda
      // (masalan, admin botni hali /start qilmagan bo'lsa) eslatma umuman yetib bormay,
      // lekin abadiy "yuborilgan" deb qayd etilib qolishi mumkin edi.
      const result = await broadcastToAdminsAndSubscribers(
        env,
        tg,
        `⏰ Eslatma: ${label} (${ev.isoDate}) ${ev.timeText} ZOOM orqali bo'lib o'tadi:\n\n${ev.title}\n🔗 ${ev.url}`,
      );
      if (result.ownerSent) {
        ev.reminded = true;
        ev.sentTo = result.sentTo;
        changed = true;
      }
    }

    remaining.push(ev);
  }

  if (changed) await savePending(env, remaining);
}

const POLL_CRON = "20 * * * *";
const SYNC_CRON = "40 * * * *";

/**
 * Cron Trigger'lar (wrangler.toml): :00 - eslatma yuborish, :20 - yangi e'lonlarni topish,
 * :40 - saytdagi o'zgarishlarni kuzatish. Ilgari uchalasi bitta ishga tushishda edi va og'ir
 * qismlar bepul tarif chegarasiga yetib, Cloudflare ishni o'rtada to'xtatgani uchun eslatmalar
 * umuman yuborilmay qolgan - endi har biri o'z chegarasi bilan alohida ishlaydi.
 */
export async function runScheduledTask(env: Env, cron: string): Promise<void> {
  try {
    if (cron === POLL_CRON) await pollForNewAnnouncements(env);
    else if (cron === SYNC_CRON) await syncPendingWithSite(env);
    else await sendDueReminders(env);
  } catch (error) {
    console.error("Scheduled task failed", cron, error);
  }
}
