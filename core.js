// Pure darshan logic, ported from darshan_watch.py. No DOM, no network.

export const HEARTBEAT_TTL_MS = 30 * 60 * 1000;
export const SLOT_OPEN_TTL_MS = 12 * 60 * 60 * 1000;
export const HTTP_405_TTL_MS = 5 * 60 * 1000;

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"];
const DAY_MS = 24 * 60 * 60 * 1000;

export class HttpStatusError extends Error {
  constructor(status) {
    super(`Darshan summary HTTP ${status}`);
    this.status = Number(status);
  }
}

export function h(value) {
  return String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function isIsoDay(text) {
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text + "T00:00:00Z"));
}

function dayToMs(day) {
  return Date.parse(day + "T00:00:00Z");
}

function msToDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}

export function asDates(value) {
  if (!Array.isArray(value)) return [];
  const out = new Set();
  for (const item of value) {
    const text = String(item).trim().slice(0, 10);
    if (isIsoDay(text)) out.add(text);
  }
  return [...out].sort();
}

export function collapseDates(dates) {
  const days = asDates(dates);
  if (!days.length) return [];
  const labels = [];
  let start = days[0];
  let prev = days[0];
  const push = () => labels.push(start === prev ? start : `${start} → ${prev}`);
  for (const day of days.slice(1)) {
    if (dayToMs(day) === dayToMs(prev) + DAY_MS) {
      prev = day;
      continue;
    }
    push();
    start = prev = day;
  }
  push();
  return labels;
}

export function datesBetween(start, end) {
  if (!isIsoDay(start) || !isIsoDay(end)) return [];
  const out = [];
  for (let ms = dayToMs(start); ms <= dayToMs(end); ms += DAY_MS) out.push(msToDay(ms));
  return out;
}

/** Accept the Decodo wrapper or the darshan JSON object. */
export function parseSummary(payload) {
  if (typeof payload === "string") payload = JSON.parse(payload);
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    throw new Error("Darshan summary is not a JSON object");
  }
  if ("results" in payload) {
    const result = (payload.results || [])[0];
    if (!result || typeof result !== "object") throw new Error("Decodo response has no result");
    const status = Number(result.status_code || 0);
    if (status && status !== 200) throw new HttpStatusError(status);
    let content = result.content;
    if (typeof content === "string") content = JSON.parse(content);
    if (!content || typeof content !== "object") throw new Error("Darshan summary body is not JSON");
    payload = content;
  }
  return {
    available: asDates(payload.availableDatesList),
    booked: asDates(payload.bookedDates),
    blocked: asDates(payload.blockedDates),
    window: asDates(payload.startAndEndDates).slice(0, 2),
    reportingTime: String(payload.reportingTime ?? "").trim(),
  };
}

export function unlistedDates(summary) {
  const win = summary.window || [];
  if (win.length < 2) return [];
  const taken = new Set([...(summary.available || []), ...(summary.booked || []), ...(summary.blocked || [])]);
  return datesBetween(win[0], win[1]).filter((d) => !taken.has(d));
}

export function otherOpenDates(available, spotlight) {
  return (available || []).filter((d) => d !== spotlight);
}

export function prettyDay(day) {
  if (!isIsoDay(day)) return day;
  const [y, m, d] = day.split("-").map(Number);
  return `${d} ${MONTHS[m - 1]} ${y}`;
}

/** "Fri 4 Dec 2026, 00:20 IST" */
export function istStamp(date) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-GB", {
      timeZone: "Asia/Kolkata",
      weekday: "short",
      day: "numeric",
      month: "short",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    })
      .formatToParts(date)
      .map((p) => [p.type, p.value]),
  );
  return `${parts.weekday} ${parts.day} ${parts.month} ${parts.year}, ${parts.hour}:${parts.minute} IST`;
}

export function formatAlert(summary, checkedAt, spotlight) {
  const available = summary.available || [];
  const booked = summary.booked || [];
  const blocked = summary.blocked || [];
  const win = summary.window || [];
  const lines = ["🛕 <b>Sabarimala Virtual-Q</b>"];
  if (available.includes(spotlight)) lines.push(`🟢 <b>${h(prettyDay(spotlight))} IS OPEN</b>`);
  const others = otherOpenDates(available, spotlight);
  if (others.length) {
    const shown = others.slice(0, 4).map(prettyDay).join(", ");
    const extra = others.length <= 4 ? "" : ` +${others.length - 4}`;
    lines.push(`🟡 <b>OTHER DATE OPEN: ${h(shown)}${extra}</b>`);
  }
  lines.push(available.length ? "<b>Slot available</b>" : "<b>No slot available</b>");
  lines.push(`• Checked: ${h(istStamp(checkedAt))}`);
  if (available.length) {
    lines.push("• Open dates:");
    for (const label of collapseDates(available)) lines.push(`  ${h(label)}`);
  } else {
    lines.push("• Open dates: none");
  }
  if (win.length >= 2) lines.push(`• Season: ${h(win[0])} → ${h(win[1])}`);
  if (booked.length) {
    lines.push(`• Booked (${booked.length}):`);
    for (const label of collapseDates(booked)) lines.push(`  ${h(label)}`);
  } else {
    lines.push("• Booked: none");
  }
  if (blocked.length) {
    lines.push("• Blocked:");
    for (const label of collapseDates(blocked)) lines.push(`  ${h(label)}`);
  }
  const missing = unlistedDates(summary);
  if (missing.length) {
    lines.push("• Not listed:");
    for (const label of collapseDates(missing)) lines.push(`  ${h(label)}`);
  }
  if (summary.reportingTime) lines.push(`• Report: ${h(summary.reportingTime)} min before the slot`);
  return lines.join("\n");
}

export function format405Alert(checkedAt) {
  return ["⚠️ <b>Sabarimala HTTP 405</b>", "Retrying in 1 minute.", `• Checked: ${h(istStamp(checkedAt))}`].join("\n");
}

export function formatFailure(reason, checkedAt) {
  return [
    "⚠️ <b>Sabarimala Virtual-Q check failed</b>",
    `• Checked: ${h(istStamp(checkedAt))}`,
    `• Error: ${h(reason)}`,
  ].join("\n");
}

export function formatSpecialCaption(day, checkedAt) {
  return [
    `🟢 <b>${h(prettyDay(day))} IS OPEN</b>`,
    "Sabarimala Virtual-Q has a slot on this date.",
    `Checked: ${h(istStamp(checkedAt))}`,
  ].join("\n");
}

export function formatOtherCaption(days, checkedAt) {
  let labels = days.slice(0, 6).map(prettyDay).join(", ");
  if (days.length > 6) labels += ` +${days.length - 6}`;
  return ["🟡 <b>SLOT AVAILABLE</b>", `Other date: ${h(labels)}`, `Checked: ${h(istStamp(checkedAt))}`].join("\n");
}

export function isHttp405(err) {
  return err?.status === 405 || String(err?.message ?? err).includes("HTTP 405");
}

export function messageTtl(kind) {
  if (kind === "slot_open") return SLOT_OPEN_TTL_MS;
  if (kind === "http_405") return HTTP_405_TTL_MS;
  return HEARTBEAT_TTL_MS;
}

export function shouldSendHeartbeat(state, nowMs, intervalMs) {
  let raw = state.lastHeartbeatAt;
  if (!raw) {
    const hb = [...(state.messages || [])].reverse().find((m) => m?.kind === "heartbeat");
    raw = hb?.sentAt;
  }
  if (!raw) return true;
  const sent = Date.parse(raw);
  if (Number.isNaN(sent)) return true;
  return nowMs - sent >= intervalMs;
}

export function shouldSend405Notice(state, nowMs) {
  const last = [...(state.messages || [])].reverse().find((m) => m?.kind === "http_405");
  if (!last) return true;
  const sent = Date.parse(last.sentAt);
  return Number.isNaN(sent) || nowMs - sent >= HTTP_405_TTL_MS;
}

/** Old heartbeats go at 30 min, slot cards at 12 h, 405 notices at 5 min. The latest stays. */
export function messagesToDelete(messages, nowMs) {
  const usable = (messages || []).filter((m) => m && m.id != null);
  if (!usable.length) return [];
  const latest = usable.reduce((a, b) => (String(b.sentAt || "") > String(a.sentAt || "") ? b : a));
  const drop = [];
  for (const msg of usable) {
    const sent = Date.parse(msg.sentAt);
    if (Number.isNaN(sent)) {
      drop.push(msg);
      continue;
    }
    const age = nowMs - sent;
    const kind = msg.kind || "heartbeat";
    if (msg.id === latest.id && kind !== "http_405") continue;
    if (msg.id === latest.id && kind === "http_405" && age < HTTP_405_TTL_MS) continue;
    if (age >= messageTtl(kind)) drop.push(msg);
  }
  return drop;
}

/** Next wall-clock boundary of the interval (like OnCalendar=*:0/5). */
export function nextBoundary(nowMs, intervalMs) {
  return Math.floor(nowMs / intervalMs) * intervalMs + intervalMs;
}
