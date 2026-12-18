import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFrameParser, matchGrantedPort, assessPageResponsiveness, clampPollInterval,
  normalizeFreezeStopMinutes, DEFAULT_FREEZE_STOP_MINUTES, PAGE_FROZEN_AFTER_MS, pickAutoConnectPort
} from '../js/serial-link.js';

test('frame parser joins split frames, skips garbage, and survives braces inside strings', () => {
  const parser = createFrameParser();
  assert.deepEqual(parser.push('noise{"a":"1"').frames, []);
  assert.deepEqual(parser.push(',"b":"{x}"}junk{"c":2}').frames, [{ a: '1', b: '{x}' }, { c: 2 }]);
  const bad = parser.push('{"broken":}{"ok":1}');
  assert.deepEqual(bad.frames, [{ ok: 1 }]);
  assert.equal(bad.parseErrors, 1);
});

test('frame parser discards an oversized buffer instead of growing without bound', () => {
  const parser = createFrameParser(16);
  const result = parser.push('{"aaaaaaaaaaaaaaaaaaaa"');
  assert.equal(result.overflowBytes > 16, true);
  assert.deepEqual(parser.push('{"ok":1}').frames, [{ ok: 1 }]);
});

test('background link opens the device the operator picked, else the usual Arduino choice', () => {
  const port = (vid, pid) => ({ getInfo: () => ({ usbVendorId: vid, usbProductId: pid }) });
  const portenta = port(0x2341, 0x025b);
  const otherArduino = port(0x2341, 0x0043);
  const other = port(0x1234, 0x0001);
  assert.equal(matchGrantedPort([otherArduino, portenta], { usbVendorId: 0x2341, usbProductId: 0x025b }), portenta);
  assert.equal(matchGrantedPort([other, otherArduino], { usbVendorId: 0x9999, usbProductId: 1 }), otherArduino);
  assert.equal(matchGrantedPort([], { usbVendorId: 0x2341 }), null);
  assert.equal(matchGrantedPort(null, null), null);
});

test('frozen screen is detected after 5 s and stopped once, only while connected, only past the limit', () => {
  const base = { oldestUnansweredPingAt: 0, unansweredPings: 10, connected: true, stopAlreadySent: false, stopAfterMs: 600_000 };
  assert.deepEqual(assessPageResponsiveness({ ...base, now: PAGE_FROZEN_AFTER_MS - 1 }), { frozen: false, silentForMs: PAGE_FROZEN_AFTER_MS - 1, shouldStop: false });
  assert.equal(assessPageResponsiveness({ ...base, now: PAGE_FROZEN_AFTER_MS }).frozen, true);
  assert.equal(assessPageResponsiveness({ ...base, now: 599_999 }).shouldStop, false);
  assert.equal(assessPageResponsiveness({ ...base, now: 600_000 }).shouldStop, true);
  assert.equal(assessPageResponsiveness({ ...base, now: 600_000, stopAlreadySent: true }).shouldStop, false);
  assert.equal(assessPageResponsiveness({ ...base, now: 600_000, connected: false }).shouldStop, false);
  assert.equal(assessPageResponsiveness({ ...base, now: 9e9, stopAfterMs: 0 }).shouldStop, false); // "Never"
});

test('poll interval and frozen-screen limit stay within their allowed values', () => {
  assert.equal(clampPollInterval('50', 1000), 200);
  assert.equal(clampPollInterval('9000', 1000), 5000);
  assert.equal(clampPollInterval('abc', 750), 750);
  assert.equal(normalizeFreezeStopMinutes(null), DEFAULT_FREEZE_STOP_MINUTES);
  assert.equal(normalizeFreezeStopMinutes('0'), 0);
  assert.equal(normalizeFreezeStopMinutes('5'), 5);
  assert.equal(normalizeFreezeStopMinutes('7'), DEFAULT_FREEZE_STOP_MINUTES);
});

/** Mirrors the background link's 1 s watch loop: assess, then ping; any page message clears the count. */
function watchLoop(events) {
  let oldest = null; let unanswered = 0; let frozen = false; const log = [];
  for (const e of events) {
    if (e.reply) { oldest = null; unanswered = 0; if (frozen) { frozen = false; log.push(['recovered', e.t]); } continue; }
    const status = assessPageResponsiveness({ oldestUnansweredPingAt: oldest, unansweredPings: unanswered, now: e.t, connected: true, stopAlreadySent: false, stopAfterMs: 600_000 });
    if (status.frozen && !frozen) { frozen = true; log.push(['frozen', e.t]); }
    if (status.shouldStop) log.push(['stop', e.t]);
    if (oldest === null) oldest = e.t; unanswered += 1; // ping sent
  }
  return log;
}

test('a stall of the link thread itself is never mistaken for a frozen page (2026-12-17 false stop)', () => {
  const events = [];
  for (let t = 0; t <= 10_000; t += 1000) events.push({ t }, { t: t + 50, reply: true }); // page answering
  // link thread stalls 6 s: no ticks, no pings; then resumes and the page keeps answering
  for (let t = 16_100; t <= 700_000; t += 1000) events.push({ t }, { t: t + 50, reply: true });
  assert.deepEqual(watchLoop(events), []);
});

test('a page that really stops answering is detected after 5 s, recovers, and only stops past the limit', () => {
  const events = [];
  for (let t = 0; t <= 3000; t += 1000) events.push({ t }, { t: t + 50, reply: true });
  for (let t = 4000; t <= 12_000; t += 1000) events.push({ t }); // page frozen 8 s
  events.push({ t: 12_100, reply: true });
  const log = watchLoop(events);
  assert.deepEqual(log.map(([k]) => k), ['frozen', 'recovered']);
  assert.equal(log[0][1], 9000);
  const long = [{ t: 0 }];
  for (let t = 1000; t <= 601_000; t += 1000) long.push({ t });
  assert.deepEqual(watchLoop(long).filter(([k]) => k === 'stop')[0], ['stop', 600_000]);
});

test('auto-connect on page load only reopens an already-allowed Arduino (the IDS controller)', () => {
  const port = vid => ({ getInfo: () => ({ usbVendorId: vid }) });
  const other = port(0x1234);
  const ids = port(0x2341);
  assert.equal(pickAutoConnectPort([other, ids]), ids);
  assert.equal(pickAutoConnectPort([other]), null); // never some other serial device
  assert.equal(pickAutoConnectPort([]), null);
  assert.equal(pickAutoConnectPort(undefined), null);
});
