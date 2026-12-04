import test from "node:test";
import assert from "node:assert/strict";
import * as c from "../core.js";

const CHECKED = new Date("2026-12-04T00:20:00+05:30");
const raw = () => ({
  availableDatesList: [],
  startAndEndDates: ["2026-12-05", "2027-03-24"],
  blockedDates: [],
  bookedDates: ["2026-12-05", "2026-12-06", "2026-12-08"],
  reportingTime: "180",
});

test("consecutive dates collapse", () => {
  assert.deepEqual(c.collapseDates(["2026-12-06", "2026-12-05", "2026-12-08", "2026-12-05"]), ["2026-12-05 → 2026-12-06", "2026-12-08"]);
});

test("empty available still builds a message", () => {
  const t = c.formatAlert(c.parseSummary(raw()), CHECKED, "2026-12-11");
  for (const s of ["No slot available", "Open dates: none", "2026-12-05 → 2026-12-06", "180 min before the slot", "Fri 4 Dec 2026, 00:20 IST"]) assert.ok(t.includes(s), s);
});

test("decodo wrapper unwrapped, unlisted dates", () => {
  const s = c.parseSummary({ results: [{ status_code: 200, content: JSON.stringify(raw()) }] });
  assert.deepEqual(s.window, ["2026-12-05", "2027-03-24"]);
  assert.equal(c.unlistedDates(s)[0], "2026-12-07");
});

test("405 from wrapper", () => {
  assert.throws(() => c.parseSummary({ results: [{ status_code: 405, content: "" }] }), (e) => c.isHttp405(e));
});

test("special and other dates", () => {
  const r = raw(); r.availableDatesList = ["2026-12-11", "2027-01-15"];
  const t = c.formatAlert(c.parseSummary(r), CHECKED, "2026-12-11");
  assert.ok(t.includes("🟢 <b>11 DEC 2026 IS OPEN</b>"));
  assert.ok(t.includes("OTHER DATE OPEN: 15 JAN 2027"));
});

test("pruning keeps latest, drops by ttl", () => {
  const now = CHECKED.getTime();
  const at = (min) => new Date(now - min * 60000).toISOString();
  const msgs = [
    { id: 1, kind: "heartbeat", sentAt: at(40) },
    { id: 2, kind: "slot_open", sentAt: at(60) },
    { id: 3, kind: "http_405", sentAt: at(6) },
    { id: 4, kind: "heartbeat", sentAt: at(31) },
  ];
  assert.deepEqual(c.messagesToDelete(msgs, now).map((m) => m.id).sort(), [1, 3, 4]);
});

test("heartbeat window and boundary", () => {
  const now = CHECKED.getTime();
  assert.equal(c.shouldSendHeartbeat({ lastHeartbeatAt: new Date(now - 10 * 60000).toISOString() }, now, 15 * 60000), false);
  assert.equal(c.shouldSendHeartbeat({ messages: [] }, now, 15 * 60000), true);
  assert.equal(c.nextBoundary(Date.parse("2026-12-04T10:03:10Z"), 300000), Date.parse("2026-12-04T10:05:00Z"));
});
