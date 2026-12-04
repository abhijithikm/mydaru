// Browser runtime: settings, timer, Decodo fetch, Telegram, cards.
import {
  collapseDates,
  format405Alert,
  formatAlert,
  formatFailure,
  formatOtherCaption,
  formatSpecialCaption,
  h,
  isHttp405,
  istStamp,
  messagesToDelete,
  nextBoundary,
  otherOpenDates,
  parseSummary,
  prettyDay,
  shouldSend405Notice,
  shouldSendHeartbeat,
  unlistedDates,
} from "./core.js";

const DECODO_URL = "https://data.decodo.com/v1/scrape";
const REFRESH_CALLBACK = "darshan_refresh";
const SETTINGS_KEY = "darshan.settings";
const STATE_KEY = "darshan.state";

const DEFAULTS = {
  decodoToken: "",
  decodoGeo: "India",
  decodoLocale: "ml-in",
  summaryUrl: "https://sabarimalaonline.org/api/eDarshan/darshansummary/100001",
  telegramEnabled: true,
  tgToken: "",
  tgChat: "",
  listenButton: false,
  deleteOld: true,
  specialDate: "2026-12-11",
  intervalMin: 5,
  heartbeatMin: 15,
  retrySec: 60,
  browserAlerts: true,
  wakeLock: false,
};

const $ = (id) => document.getElementById(id);

function load(key, fallback) {
  try {
    const raw = JSON.parse(localStorage.getItem(key));
    return raw && typeof raw === "object" ? { ...fallback, ...raw } : { ...fallback };
  } catch {
    return { ...fallback };
  }
}

let settings = load(SETTINGS_KEY, DEFAULTS);
let state = load(STATE_KEY, {
  messages: [],
  lastHeartbeatAt: null,
  summary: null,
  checkedAt: null,
  error: "",
  autoRun: false,
  nextRunAt: null,
  retryPending: false,
  tgOffset: 0,
});
let running = false;
let wakeLock = null;
let listening = false;

const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
const saveState = () => localStorage.setItem(STATE_KEY, JSON.stringify(state));
const intervalMs = () => Math.max(1, Number(settings.intervalMin) || 5) * 60_000;
const heartbeatMs = () => Math.max(1, Number(settings.heartbeatMin) || 15) * 60_000;
const retryMs = () => Math.max(15, Number(settings.retrySec) || 60) * 1000;

// ---------- log ----------
function log(text, tone = "") {
  const li = document.createElement("li");
  if (tone) li.className = tone;
  li.textContent = `${new Date().toLocaleTimeString()}  ${text}`;
  const list = $("log");
  list.prepend(li);
  while (list.children.length > 200) list.lastChild.remove();
  (tone === "error" ? console.error : console.log)("[darshan]", text);
}

// ---------- network ----------
async function fetchSummary() {
  const token = settings.decodoToken.trim();
  if (!token) throw new Error("Decodo API token is not set (open Settings)");
  const body = {
    url: settings.summaryUrl.trim() || DEFAULTS.summaryUrl,
    http_method: "POST",
    payload: "", // base64 of an empty body
    geo: settings.decodoGeo.trim() || "India",
    locale: settings.decodoLocale.trim() || "ml-in",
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
  };
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 90_000);
  let resp;
  try {
    resp = await fetch(DECODO_URL, {
      method: "POST",
      headers: { Accept: "application/json", Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: ctrl.signal,
    });
  } catch (err) {
    throw new Error(`Decodo request failed: ${err.name === "AbortError" ? "timed out" : err.message}`);
  } finally {
    clearTimeout(timer);
  }
  const raw = await resp.text();
  if (!resp.ok) throw new Error(`Decodo HTTP ${resp.status}: ${raw.slice(0, 300)}`);
  return parseSummary(raw);
}

const telegramOn = () => settings.telegramEnabled && settings.tgToken.trim() && String(settings.tgChat).trim();

async function tg(method, body) {
  // URLSearchParams / FormData bodies keep this a "simple" CORS request.
  const resp = await fetch(`https://api.telegram.org/bot${settings.tgToken.trim()}/${method}`, { method: "POST", body });
  const json = await resp.json().catch(() => ({}));
  if (!json.ok) throw new Error(`Telegram ${method}: ${json.description || resp.status}`);
  return json.result;
}

const keyboard = () =>
  settings.listenButton
    ? JSON.stringify({ inline_keyboard: [[{ text: "Get fresh update now", callback_data: REFRESH_CALLBACK }]] })
    : null;

async function sendMessage(text) {
  if (!telegramOn()) return null;
  const body = new URLSearchParams({ chat_id: settings.tgChat, text, parse_mode: "HTML" });
  const kb = keyboard();
  if (kb) body.set("reply_markup", kb);
  try {
    return (await tg("sendMessage", body)).message_id;
  } catch (err) {
    log(err.message, "error");
    return null;
  }
}

async function sendPhoto(blob, caption, filename) {
  if (!telegramOn()) return null;
  const body = new FormData();
  body.set("chat_id", settings.tgChat);
  body.set("caption", caption);
  body.set("parse_mode", "HTML");
  const kb = keyboard();
  if (kb) body.set("reply_markup", kb);
  body.set("photo", blob, filename);
  try {
    return (await tg("sendPhoto", body)).message_id;
  } catch (err) {
    log(err.message, "error");
    return null;
  }
}

async function deleteMessage(id) {
  try {
    await tg("deleteMessage", new URLSearchParams({ chat_id: settings.tgChat, message_id: String(id) }));
    return true;
  } catch (err) {
    // Telegram refuses deletes after 48 h; forget those instead of retrying forever.
    return /not found|can't be deleted/i.test(err.message);
  }
}

function recordMessage(id, kind, at) {
  if (id) state.messages.push({ id, kind, sentAt: at.toISOString() });
}

async function pruneMessages(now) {
  if (!settings.deleteOld || !telegramOn()) return;
  const drop = new Set(messagesToDelete(state.messages, now.getTime()).map((m) => m.id));
  const kept = [];
  for (const msg of state.messages) {
    if (drop.has(msg.id) && (await deleteMessage(msg.id))) {
      log(`Deleted Telegram message ${msg.id} (${msg.kind})`);
      continue;
    }
    kept.push(msg);
  }
  state.messages = kept;
}

// ---------- cards (canvas, same layout as the Python PNGs) ----------
function fitFont(ctx, text, maxWidth, size) {
  while (size > 18) {
    ctx.font = `800 ${size}px system-ui, sans-serif`;
    if (ctx.measureText(text).width <= maxWidth) break;
    size -= 2;
  }
  return size;
}

function canvasToBlob(canvas) {
  return new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
}

function renderSpecialCard(day) {
  const c = Object.assign(document.createElement("canvas"), { width: 960, height: 540 });
  const x = c.getContext("2d");
  const [green, dark, white] = ["rgb(14,128,58)", "rgb(4,64,28)", "#fff"];
  x.fillStyle = green; x.fillRect(0, 0, 960, 540);
  x.fillStyle = dark; x.fillRect(0, 0, 960, 28); x.fillRect(0, 512, 960, 28);
  x.fillStyle = white; x.fillRect(18, 18, 924, 504);
  x.fillStyle = green; x.fillRect(34, 34, 892, 472);
  x.fillStyle = dark; x.fillRect(140, 360, 680, 108);
  x.fillStyle = white; x.textAlign = "center"; x.textBaseline = "middle";
  x.font = "800 64px system-ui, sans-serif"; x.fillText("SABARIMALA", 480, 115);
  fitFont(x, prettyDay(day), 840, 110); x.fillText(prettyDay(day), 480, 250);
  x.font = "800 72px system-ui, sans-serif"; x.fillText("SLOT OPEN", 480, 416);
  return canvasToBlob(c);
}

function renderOtherCard(days) {
  const c = Object.assign(document.createElement("canvas"), { width: 960, height: 540 });
  const x = c.getContext("2d");
  const [navy, gold, cream] = ["rgb(18,36,86)", "rgb(232,176,36)", "rgb(255,244,214)"];
  x.fillStyle = navy; x.fillRect(0, 0, 960, 540);
  x.fillStyle = gold; x.fillRect(0, 0, 72, 540); x.fillRect(84, 430, 876, 110);
  x.fillStyle = cream; x.fillRect(72, 0, 12, 540);
  x.textAlign = "center"; x.textBaseline = "top";
  const cx = 84 + (960 - 84) / 2;
  x.fillStyle = gold; x.font = "800 64px system-ui, sans-serif"; x.fillText("SLOT AVAILABLE", cx, 64);
  const labels = days.slice(0, 3).map(prettyDay);
  if (days.length > 3) labels.push("MORE DATES");
  x.fillStyle = cream;
  let y = 160;
  const size = labels.length > 2 ? 54 : 76;
  for (const label of labels) {
    const s = fitFont(x, label, 800, size);
    x.fillText(label, cx, y);
    y += s + 14;
  }
  x.fillStyle = navy; x.font = "800 56px system-ui, sans-serif"; x.fillText("SABARIMALA", cx, 456);
  return canvasToBlob(c);
}

// ---------- browser alerts ----------
function beep() {
  try {
    const ac = new AudioContext();
    [0, 0.35, 0.7].forEach((t) => {
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.frequency.value = 880;
      g.gain.setValueAtTime(0.25, ac.currentTime + t);
      g.gain.exponentialRampToValueAtTime(0.001, ac.currentTime + t + 0.3);
      o.connect(g).connect(ac.destination);
      o.start(ac.currentTime + t);
      o.stop(ac.currentTime + t + 0.3);
    });
  } catch { /* audio blocked until the user interacts */ }
}

function browserAlert(title, body) {
  if (!settings.browserAlerts) return;
  beep();
  if ("Notification" in window && Notification.permission === "granted") {
    new Notification(title, { body, icon: "data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 100 100'><text y='.9em' font-size='90'>🛕</text></svg>" });
  }
}

// ---------- one check (mirrors darshan_watch.run) ----------
async function runCheck({ force = false } = {}) {
  if (running) return;
  running = true;
  render();
  const checkedAt = new Date();
  const retryRun = state.retryPending;
  state.retryPending = false;
  try {
    let summary;
    try {
      summary = await fetchSummary();
    } catch (err) {
      log(`Check failed: ${err.message}`, "error");
      state.checkedAt = checkedAt.toISOString();
      if (isHttp405(err)) {
        state.retryPending = true;
        state.nextRunAt = checkedAt.getTime() + retryMs();
        state.error = `${err.message}; retry in ${Math.round(retryMs() / 1000)} s`;
        await pruneMessages(checkedAt);
        if (shouldSend405Notice(state, checkedAt.getTime())) {
          recordMessage(await sendMessage(format405Alert(checkedAt)), "http_405", checkedAt);
        }
        return;
      }
      state.error = err.message;
      recordMessage(await sendMessage(formatFailure(err.message, checkedAt)), "heartbeat", checkedAt);
      await pruneMessages(checkedAt);
      return;
    }

    state.summary = summary;
    state.checkedAt = checkedAt.toISOString();
    state.error = "";
    const spotlight = settings.specialDate;
    const special = summary.available.includes(spotlight);
    const others = otherOpenDates(summary.available, spotlight);
    const slotOpen = special || others.length > 0;
    log(
      `Available ${summary.available.length}, booked ${summary.booked.length}, season ${summary.window.join(" → ") || "?"}`,
      slotOpen ? "good" : "",
    );
    if (special) browserAlert(`${prettyDay(spotlight)} IS OPEN`, "Sabarimala Virtual-Q has a slot on your date.");
    else if (others.length) browserAlert("Sabarimala slot available", others.slice(0, 6).map(prettyDay).join(", "));

    if (!slotOpen && !force && !retryRun && !shouldSendHeartbeat(state, checkedAt.getTime(), heartbeatMs())) {
      log(`No slot; Telegram status waits for the ${settings.heartbeatMin}-minute window`);
      await pruneMessages(checkedAt);
      return;
    }
    if (!telegramOn()) return;
    const id = await sendMessage(formatAlert(summary, checkedAt, spotlight));
    if (!id) return;
    recordMessage(id, slotOpen ? "slot_open" : "heartbeat", checkedAt);
    if (special) {
      const blob = await renderSpecialCard(spotlight);
      recordMessage(await sendPhoto(blob, formatSpecialCaption(spotlight, checkedAt), "sabarimala-date-open.png"), "slot_open", checkedAt);
    }
    if (others.length) {
      const blob = await renderOtherCard(others);
      recordMessage(await sendPhoto(blob, formatOtherCaption(others, checkedAt), "sabarimala-other-open.png"), "slot_open", checkedAt);
    }
    if (!slotOpen) state.lastHeartbeatAt = checkedAt.toISOString();
    log("Sent to Telegram", "good");
    await pruneMessages(checkedAt);
  } finally {
    if (!state.retryPending && state.autoRun) state.nextRunAt = nextBoundary(Date.now(), intervalMs());
    running = false;
    saveState();
    render();
  }
}

// ---------- Telegram "Get fresh update now" button ----------
async function listenLoop() {
  if (listening) return;
  listening = true;
  log("Listening for the Telegram refresh button");
  try {
    await tg("deleteWebhook", new URLSearchParams({ drop_pending_updates: "false" })).catch(() => {});
    while (settings.listenButton && telegramOn()) {
      try {
        const updates = await tg(
          "getUpdates",
          new URLSearchParams({ offset: String(state.tgOffset || 0), timeout: "30", allowed_updates: '["callback_query"]' }),
        );
        for (const u of updates) {
          state.tgOffset = Math.max(state.tgOffset || 0, u.update_id + 1);
          const q = u.callback_query;
          if (!q || q.data !== REFRESH_CALLBACK) continue;
          const allowed = String(settings.tgChat);
          if (String(q.message?.chat?.id) !== allowed && String(q.from?.id) !== allowed) continue;
          tg("answerCallbackQuery", new URLSearchParams({ callback_query_id: q.id, text: "Fetching darshan now" })).catch(() => {});
          log("Fresh update requested from Telegram");
          await runCheck({ force: true });
        }
        saveState();
      } catch (err) {
        log(`getUpdates: ${err.message}`, "error");
        await new Promise((r) => setTimeout(r, /Conflict/.test(err.message) ? 30_000 : 3000));
      }
    }
  } finally {
    listening = false;
  }
}

// ---------- timer ----------
async function setWakeLock(on) {
  try {
    if (on && settings.wakeLock && "wakeLock" in navigator && !wakeLock) {
      wakeLock = await navigator.wakeLock.request("screen");
      wakeLock.addEventListener("release", () => (wakeLock = null));
    } else if (!on && wakeLock) {
      await wakeLock.release();
    }
  } catch { /* not allowed while hidden */ }
}

function startAuto(runNow = true) {
  state.autoRun = true;
  state.nextRunAt = runNow ? Date.now() : nextBoundary(Date.now(), intervalMs());
  saveState();
  setWakeLock(true);
  if (settings.browserAlerts && "Notification" in window && Notification.permission === "default") {
    Notification.requestPermission();
  }
  log(`Auto-run on: every ${settings.intervalMin} min`);
  render();
}

function stopAuto() {
  state.autoRun = false;
  state.retryPending = false;
  state.nextRunAt = null;
  saveState();
  setWakeLock(false);
  log("Auto-run off");
  render();
}

function tick() {
  if (state.autoRun && !running && state.nextRunAt && Date.now() >= state.nextRunAt) runCheck();
  renderCountdown();
}

// ---------- render ----------
function fmtCountdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const hh = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return hh ? `${hh}:${mm}:${ss}` : `${mm}:${ss}`;
}

function renderCountdown() {
  const cd = $("countdown");
  if (running) {
    cd.textContent = "Checking…";
    $("next-label").textContent = "Now";
  } else if (state.autoRun && state.nextRunAt) {
    cd.textContent = fmtCountdown(state.nextRunAt - Date.now());
    $("next-label").textContent = state.retryPending ? "405 retry in" : "Next check in";
  } else {
    cd.textContent = "--:--";
    $("next-label").textContent = "Auto-run is off";
  }
}

function pills(dates, cls = "") {
  return dates.length ? collapseDates(dates).map((d) => `<span class="pill ${cls}">${h(d)}</span>`).join("") : "none";
}

function render() {
  $("toggle").textContent = state.autoRun ? "Stop auto-run" : "Start auto-run";
  $("check-now").disabled = running;
  const status = $("status");
  const s = state.summary;
  const spotlight = settings.specialDate;
  if (state.error) {
    status.dataset.tone = "error";
    status.textContent = `⚠️ ${state.error}`;
  } else if (!s) {
    status.dataset.tone = "idle";
    status.textContent = "Not checked yet";
  } else if (s.available.includes(spotlight)) {
    status.dataset.tone = "open";
    status.textContent = `🟢 ${prettyDay(spotlight)} IS OPEN`;
  } else if (s.available.length) {
    status.dataset.tone = "other";
    status.textContent = `🟡 Slot available: ${s.available.slice(0, 4).map(prettyDay).join(", ")}${s.available.length > 4 ? " …" : ""}`;
  } else {
    status.dataset.tone = "idle";
    status.textContent = "No slot available";
  }
  document.title = status.dataset.tone === "open" || status.dataset.tone === "other" ? "🟢 SLOT OPEN – Virtual-Q" : "Sabarimala Virtual-Q Watch";

  const bits = [];
  if (state.checkedAt) bits.push(`Last check: ${istStamp(new Date(state.checkedAt))}`);
  bits.push(`Watching ${prettyDay(spotlight)}`);
  bits.push(`Every ${settings.intervalMin} min`);
  bits.push(telegramOn() ? "Telegram on" : "Telegram off");
  $("meta").textContent = bits.join(" · ");

  if (s) {
    const missing = unlistedDates(s);
    $("result").innerHTML = `
      <dl class="dates">
        <dt>Open</dt><dd>${s.available.length ? s.available.map((d) => `<span class="pill open ${d === spotlight ? "watch" : ""}">${h(prettyDay(d))}</span>`).join("") : "none"}</dd>
        <dt>Season</dt><dd>${s.window.length >= 2 ? `${h(s.window[0])} → ${h(s.window[1])}` : "unknown"}</dd>
        <dt>Booked (${s.booked.length})</dt><dd>${pills(s.booked)}</dd>
        ${s.blocked.length ? `<dt>Blocked</dt><dd>${pills(s.blocked)}</dd>` : ""}
        ${missing.length ? `<dt>Not listed</dt><dd>${pills(missing)}</dd>` : ""}
        ${s.reportingTime ? `<dt>Report</dt><dd>${h(s.reportingTime)} min before the slot</dd>` : ""}
      </dl>`;
  }
  renderCountdown();
}

// ---------- settings form ----------
function fillForm() {
  const form = $("settings");
  for (const [key, value] of Object.entries(settings)) {
    const el = form.elements[key];
    if (!el) continue;
    if (el.type === "checkbox") el.checked = Boolean(value);
    else el.value = value ?? "";
  }
}

$("settings").addEventListener("submit", (e) => {
  e.preventDefault();
  const form = e.target;
  const next = { ...settings };
  for (const key of Object.keys(DEFAULTS)) {
    const el = form.elements[key];
    if (!el) continue;
    next[key] = el.type === "checkbox" ? el.checked : el.type === "number" ? Number(el.value) || DEFAULTS[key] : el.value.trim();
  }
  const intervalChanged = next.intervalMin !== settings.intervalMin;
  settings = next;
  saveSettings();
  if (intervalChanged && state.autoRun && !state.retryPending) state.nextRunAt = nextBoundary(Date.now(), intervalMs());
  saveState();
  log("Settings saved", "good");
  if (settings.listenButton) listenLoop();
  render();
});

$("test-telegram").addEventListener("click", async () => {
  $("settings").requestSubmit();
  if (!telegramOn()) return log("Telegram is off or missing the token / chat ID", "error");
  const id = await sendMessage(`🛕 <b>Virtual-Q watch connected</b>\n• ${h(istStamp(new Date()))}`);
  if (id) {
    recordMessage(id, "heartbeat", new Date());
    saveState();
    log("Test message sent", "good");
  }
});

$("reset-state").addEventListener("click", () => {
  if (!confirm("Forget the list of sent Telegram messages? They will no longer be deleted automatically.")) return;
  state.messages = [];
  state.lastHeartbeatAt = null;
  saveState();
  log("Sent-message list cleared");
});

$("toggle").addEventListener("click", () => (state.autoRun ? stopAuto() : startAuto(true)));
$("check-now").addEventListener("click", () => runCheck({ force: true }));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible") {
    if (state.autoRun) setWakeLock(true);
    tick();
  }
});

// ---------- boot ----------
fillForm();
if (!settings.decodoToken) $("settings-box").open = true;
render();
if (state.autoRun) {
  log("Resuming auto-run");
  if (!state.nextRunAt || state.nextRunAt < Date.now()) state.nextRunAt = Date.now();
  setWakeLock(true);
}
if (settings.listenButton && telegramOn()) listenLoop();
setInterval(tick, 1000);
