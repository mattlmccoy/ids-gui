import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createFrameParser, matchGrantedPort, assessPageResponsiveness, clampPollInterval,
  normalizeFreezeStopMinutes, DEFAULT_FREEZE_STOP_MINUTES, PAGE_FROZEN_AFTER_MS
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
  const base = { lastPageReplyAt: 0, connected: true, stopAlreadySent: false, stopAfterMs: 600_000 };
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
