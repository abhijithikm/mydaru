// Headless watcher for GitHub Actions (or any Node 20+ machine).
// Loops for RUN_MINUTES, checking on every INTERVAL_MIN boundary, then exits
// so the next scheduled run takes over. State is kept in STATE_FILE.
import fs from "node:fs";
import path from "node:path";
import * as c from "../core.js";
import { renderOtherCard, renderSpecialCard } from "./cards.js";

const env = (key, fallback = "") => (process.env[key] ?? "").trim() || fallback;
const DECODO_TOKEN = env("DECODO_API_TOKEN");
const TG_TOKEN = env("TELEGRAM_BOT_TOKEN");
const TG_CHAT = env("TELEGRAM_CHAT_ID");
const SUMMARY_URL = env("DARSHAN_SUMMARY_URL", "https://sabarimalaonline.org/api/eDarshan/darshansummary/100001");
const SPECIAL_DATE = env("DARSHAN_SPECIAL_DATE", "2026-12-11").slice(0, 10);
const GEO = env("DECODO_GEO", "India");
const LOCALE = env("DECODO_LOCALE", "ml-in");
const INTERVAL_MS = Number(env("INTERVAL_MIN", "5")) * 60_000;
const HEARTBEAT_MS = Number(env("HEARTBEAT_MIN", "15")) * 60_000;
const RETRY_MS = Number(env("RETRY_SEC", "60")) * 1000;
const RUN_RAW = env("RUN_MINUTES", "0"); // 0 = one check and exit, "forever" = never stop
const RUN_MS = RUN_RAW === "forever" ? Infinity : Number(RUN_RAW) * 60_000;
const LISTEN = env("LISTEN_BUTTON") === "1";
const DELETE_OLD = env("DELETE_OLD", "1") === "1";
const STATE_FILE = env("STATE_FILE", "state/darshan.json");
const REFRESH_CALLBACK = "darshan_refresh";

const log = (...args) => console.log(new Date().toISOString(), ...args);
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

// ---------- state ----------
function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, "utf8"));
    if (s && typeof s === "object") return { messages: [], tgOffset: 0, ...s };
  } catch { /* first run */ }
  return { messages: [], tgOffset: 0, lastHeartbeatAt: null };
}

let state = loadState();

function saveState() {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(state, null, 2));
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
}

// ---------- network ----------
async function fetchSummary() {
  if (!DECODO_TOKEN) throw new Error("DECODO_API_TOKEN is not set");
  let resp;
  try {
    resp = await fetch("https://data.decodo.com/v1/scrape", {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${DECODO_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        url: SUMMARY_URL,
        http_method: "POST",
        payload: "",
        geo: GEO,
        locale: LOCALE,
        proxy_pool: "premium",
        force_headers: true,
        headers: {
          accept: "application/json, text/plain, */*",
          "accept-language": "en-GB,en;q=0.9,en-US;q=0.8",
          "content-type": "application/json",
          origin: "https://sabarimalaonline.org",
          referer: "https://sabarimalaonline.org/",
        },
        successful_status_codes: [200, 201, 204, 400, 401, 403, 404, 405, 415, 422, 500, 502],
      }),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    throw new Error(`Decodo request failed: ${err.name === "TimeoutError" ? "timed out" : err.message}`);
  }
  const raw = await resp.text();
  if (!resp.ok) throw new Error(`Decodo HTTP ${resp.status}: ${raw.slice(0, 300)}`);
  return c.parseSummary(raw);
}

const telegramOn = Boolean(TG_TOKEN && TG_CHAT);

async function tg(method, body, timeoutMs = 20_000) {
  const resp = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/${method}`, {
    method: "POST",
    body,
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await resp.json().catch(() => ({}));
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description || resp.status}`);
  return json.result;
}

const keyboard = () =>
  LISTEN ? JSON.stringify({ inline_keyboard: [[{ text: "Get fresh update now", callback_data: REFRESH_CALLBACK }]] }) : null;

async function sendMessage(text) {
  if (!telegramOn) return log("Telegram off. Would send:\n" + text), null;
  const body = new URLSearchParams({ chat_id: TG_CHAT, text, parse_mode: "HTML" });
  if (keyboard()) body.set("reply_markup", keyboard());
  try {
    return (await tg("sendMessage", body)).message_id;
  } catch (err) {
    log(err.message);
    return null;
  }
}

async function sendPhoto(png, caption, filename) {
  if (!telegramOn) return null;
  const body = new FormData();
  body.set("chat_id", TG_CHAT);
  body.set("caption", caption);
  body.set("parse_mode", "HTML");
  if (keyboard()) body.set("reply_markup", keyboard());
  body.set("photo", new Blob([png], { type: "image/png" }), filename);
  try {
    return (await tg("sendPhoto", body)).message_id;
  } catch (err) {
    log(err.message);
    return null;
  }
}

function record(id, kind, at) {
  if (id) state.messages.push({ id, kind, sentAt: at.toISOString() });
}

async function prune(now) {
  if (!DELETE_OLD || !telegramOn) return;
  const drop = new Set(c.messagesToDelete(state.messages, now.getTime()).map((m) => m.id));
  const kept = [];
  for (const msg of state.messages) {
    if (drop.has(msg.id)) {
      try {
        await tg("deleteMessage", new URLSearchParams({ chat_id: TG_CHAT, message_id: String(msg.id) }));
        log(`Deleted message ${msg.id} (${msg.kind})`);
        continue;
      } catch (err) {
        // Telegram refuses deletes after 48 h: forget those.
        if (/not found|can't be deleted/i.test(err.message)) continue;
      }
    }
    kept.push(msg);
  }
  state.messages = kept;
}

// ---------- one check (mirrors darshan_watch.run). Returns ms until the next check. ----------
async function runCheck({ force = false, retryRun = false } = {}) {
  const at = new Date();
  let summary;
  try {
    summary = await fetchSummary();
  } catch (err) {
    log(`Check failed: ${err.message}`);
    state.checkedAt = at.toISOString();
    state.error = err.message;
    if (c.isHttp405(err)) {
      await prune(at);
      if (c.shouldSend405Notice(state, at.getTime())) record(await sendMessage(c.format405Alert(at)), "http_405", at);
      saveState();
      return { retry: true };
    }
    record(await sendMessage(c.formatFailure(err.message, at)), "heartbeat", at);
    await prune(at);
    saveState();
    return { retry: false };
  }

  state.checkedAt = at.toISOString();
  state.error = "";
  state.summary = summary;
  const special = summary.available.includes(SPECIAL_DATE);
  const others = c.otherOpenDates(summary.available, SPECIAL_DATE);
  const slotOpen = special || others.length > 0;
  log(`Available ${summary.available.length} [${summary.available.join(", ")}], booked ${summary.booked.length}`);

  if (!slotOpen && !force && !retryRun && !c.shouldSendHeartbeat(state, at.getTime(), HEARTBEAT_MS)) {
    log("No slot; status waits for the heartbeat window");
  } else {
    const id = await sendMessage(c.formatAlert(summary, at, SPECIAL_DATE));
    if (id) {
      record(id, slotOpen ? "slot_open" : "heartbeat", at);
      if (special) {
        record(await sendPhoto(renderSpecialCard(SPECIAL_DATE), c.formatSpecialCaption(SPECIAL_DATE, at), "sabarimala-date-open.png"), "slot_open", at);
      }
      if (others.length) {
        record(await sendPhoto(renderOtherCard(others), c.formatOtherCaption(others, at), "sabarimala-other-open.png"), "slot_open", at);
      }
      if (!slotOpen) state.lastHeartbeatAt = at.toISOString();
      log("Sent to Telegram");
    }
  }
  await prune(at);
  saveState();
  return { retry: false };
}

// ---------- wait, answering the Telegram button meanwhile ----------
async function waitUntil(targetMs) {
  while (Date.now() < targetMs) {
    const left = targetMs - Date.now();
    if (!LISTEN || !telegramOn) {
      await sleep(Math.min(left, 30_000));
      continue;
    }
    const timeout = Math.max(1, Math.min(30, Math.floor(left / 1000)));
    try {
      const updates = await tg(
        "getUpdates",
        new URLSearchParams({ offset: String(state.tgOffset || 0), timeout: String(timeout), allowed_updates: '["callback_query"]' }),
        (timeout + 15) * 1000,
      );
      for (const u of updates) {
        state.tgOffset = Math.max(state.tgOffset || 0, u.update_id + 1);
        const q = u.callback_query;
        if (!q || q.data !== REFRESH_CALLBACK) continue;
        if (String(q.message?.chat?.id) !== TG_CHAT && String(q.from?.id) !== TG_CHAT) continue;
        tg("answerCallbackQuery", new URLSearchParams({ callback_query_id: q.id, text: "Fetching darshan now" })).catch(() => {});
        log("Fresh update requested from Telegram");
        saveState();
        return true;
      }
      saveState();
    } catch (err) {
      log(`getUpdates: ${err.message}`);
      await sleep(Math.min(left, /Conflict/.test(err.message) ? 30_000 : 3000));
    }
  }
  return false;
}

// ---------- main loop ----------
let stopping = false;
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => {
    log(`${sig}: saving state and exiting`);
    stopping = true;
    saveState();
    process.exit(0);
  });
}

async function main() {
  if (!DECODO_TOKEN) {
    log("DECODO_API_TOKEN is missing: add it under repo Settings → Secrets and variables → Actions");
    process.exit(1);
  }
  if (!telegramOn) log("Warning: Telegram token or chat ID missing; messages are only logged");
  const deadline = Date.now() + RUN_MS;
  log(`Watching ${SPECIAL_DATE}; every ${INTERVAL_MS / 60000} min${RUN_MS === Infinity ? " (forever)" : RUN_MS ? ` until ${new Date(deadline).toISOString()}` : " (once)"}`);
  if (LISTEN && telegramOn) await tg("deleteWebhook", new URLSearchParams({ drop_pending_updates: "false" })).catch(() => {});

  let force = env("FORCE_ALERT") === "1";
  let retryRun = false;
  while (!stopping) {
    const { retry } = await runCheck({ force, retryRun });
    force = false;
    retryRun = retry;
    if (!RUN_MS) break;
    const next = retry ? Date.now() + RETRY_MS : c.nextBoundary(Date.now(), INTERVAL_MS);
    if (next >= deadline) break;
    if (retry) log(`HTTP 405: retrying in ${RETRY_MS / 1000} s`);
    force = await waitUntil(next);
  }
  saveState();
  log("Run finished; the next scheduled run takes over");
}

main().catch((err) => {
  log("Fatal:", err.stack || err);
  saveState();
  process.exit(1);
});
