import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyPriorSession, trimIncidents, canClaimSessionMarker } from '../js/incident-log.js';

test('unclean session detection requires an active stale heartbeat', () => {
  const now = Date.parse('2026-11-19T12:00:00Z');
  const stale = {
    id: 'prior-session', active: true, cleanExit: false,
    startedAt: '2026-11-19T02:00:00Z', heartbeatAt: '2026-11-19T02:05:00Z',
    lastTelemetryAt: '2026-11-19T02:04:58Z', connection: 'CONNECTED', visibility: 'visible'
  };
  assert.deepEqual(classifyPriorSession(stale, now, 45_000), {
    previousSessionId: 'prior-session',
    previousStartedAt: '2026-11-19T02:00:00Z',
    lastHeartbeatAt: '2026-11-19T02:05:00Z',
    lastTelemetryAt: '2026-11-19T02:04:58Z',
    lastConnection: 'CONNECTED',
    lastVisibility: 'visible',
    lastHeapMB: null,
    detectedAfterMs: now - Date.parse('2026-11-19T02:05:00Z')
  });
  assert.equal(classifyPriorSession({ ...stale, active: false }, now, 45_000), null);
  assert.equal(classifyPriorSession({ ...stale, cleanExit: true }, now, 45_000), null);
  assert.equal(classifyPriorSession({ ...stale, heartbeatAt: '2026-11-19T11:59:50Z' }, now, 45_000), null);
});

test('incident retention keeps only valid newest entries', () => {
  const entry = index => ({ at: new Date(index * 1000).toISOString(), type: `event-${index}` });
  assert.deepEqual(trimIncidents([entry(1), null, entry(2), entry(3)], 2).map(item => item.type), ['event-2', 'event-3']);
  assert.deepEqual(trimIncidents(null, 2), []);
});

test('prior-session report carries the last recorded page memory', () => {
  const now = Date.parse('2026-12-10T22:00:00Z');
  const marker = { id: 'p', active: true, cleanExit: false, heartbeatAt: '2026-12-10T21:52:00Z', heapMB: 1830 };
  assert.equal(classifyPriorSession(marker, now, 45_000).lastHeapMB, 1830);
});

test('a live session reclaims the heartbeat marker from a dead or discarded page instance', () => {
  const now = Date.parse('2026-12-10T22:00:00Z');
  const fresh = { id: 'other', active: true, cleanExit: false, heartbeatAt: '2026-12-10T21:59:50Z' };
  // Another instance that is genuinely alive keeps the marker.
  assert.equal(canClaimSessionMarker(fresh, 'mine', now, 45_000), false);
  // A prerender that wrote once and was discarded (the 2026-12-09 case) is reclaimed.
  assert.equal(canClaimSessionMarker({ ...fresh, heartbeatAt: '2026-12-09T20:19:30Z' }, 'mine', now, 45_000), true);
  assert.equal(canClaimSessionMarker({ ...fresh, cleanExit: true }, 'mine', now, 45_000), true);
  assert.equal(canClaimSessionMarker({ ...fresh, id: 'mine' }, 'mine', now, 45_000), true);
  assert.equal(canClaimSessionMarker(null, 'mine', now, 45_000), true);
  assert.equal(canClaimSessionMarker(fresh, '', now, 45_000), false);
});
