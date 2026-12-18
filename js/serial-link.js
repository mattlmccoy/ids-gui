/* ===== serial-link.js — Pure serial-link helpers shared by the page and the background link =====
   No DOM, navigator or store access, so the same logic runs in the page, in the link worker,
   and under node:test. */

import { selectReconnectPort } from './serial-reconnect.js';

export const ARDUINO_VENDOR_ID = 0x2341;
export const BAUD_RATE = 115200;
export const BUFFER_MAX = 8192; // 8 KB overflow guard
export const LINK_PROBE_TIMEOUT_MS = 3000;
export const POLL_INTERVAL_MIN_MS = 200;
export const POLL_INTERVAL_MAX_MS = 5000;

/** How often the background link checks that the page is still responding. */
export const PAGE_PING_INTERVAL_MS = 1000;
/** No answer from the page for this long = the screen is frozen (plain grey). */
export const PAGE_FROZEN_AFTER_MS = 5000;
/**
 * Default: a screen frozen this long sends All Modes Off on purpose. The background link keeps the
 * controller polled through short freezes, but nobody can see alarms on a frozen screen, so the
 * machine must not run unattended indefinitely. 0 disables the deliberate stop.
 */
export const DEFAULT_FREEZE_STOP_MINUTES = 10;
export const FREEZE_STOP_MINUTE_OPTIONS = [0, 2, 5, 10, 30];

export function clampPollInterval(ms, current) {
  const parsed = parseInt(ms, 10);
  if (!Number.isFinite(parsed)) return current;
  return Math.max(POLL_INTERVAL_MIN_MS, Math.min(POLL_INTERVAL_MAX_MS, parsed));
}

export function normalizeFreezeStopMinutes(value) {
  if (value === null || value === undefined || value === '') return DEFAULT_FREEZE_STOP_MINUTES;
  const parsed = Number(value);
  return FREEZE_STOP_MINUTE_OPTIONS.includes(parsed) ? parsed : DEFAULT_FREEZE_STOP_MINUTES;
}

/**
 * Brace-counting JSON frame parser. Extracts complete JSON objects, handles partial frames,
 * nested braces, strings containing braces, and garbage between frames.
 */
export function createFrameParser(max = BUFFER_MAX) {
  let buffer = '';
  return {
    reset() { buffer = ''; },
    /** @returns {{ frames: object[], overflowBytes: number, parseErrors: number }} */
    push(chunk) {
      buffer += chunk;
      if (buffer.length > max) {
        const overflowBytes = buffer.length;
        buffer = '';
        return { frames: [], overflowBytes, parseErrors: 0 };
      }
      const frames = [];
      let parseErrors = 0;
      let safety = 50; // prevent an unbounded loop on pathological input
      while (safety-- > 0) {
        const start = buffer.indexOf('{');
        if (start === -1) { buffer = ''; break; } // no JSON anywhere, discard garbage
        if (start > 0) buffer = buffer.substring(start);

        let depth = 0;
        let end = -1;
        let inString = false;
        let escaped = false;
        for (let i = 0; i < buffer.length; i++) {
          const ch = buffer[i];
          if (escaped) { escaped = false; continue; }
          if (ch === '\\' && inString) { escaped = true; continue; }
          if (ch === '"') { inString = !inString; continue; }
          if (inString) continue;
          if (ch === '{') depth++;
          if (ch === '}') {
            depth--;
            if (depth === 0) { end = i; break; }
          }
        }
        if (end === -1) break; // incomplete frame, wait for more data

        const frame = buffer.substring(0, end + 1);
        buffer = buffer.substring(end + 1);
        try { frames.push(JSON.parse(frame)); } catch (_) { parseErrors += 1; }
      }
      return { frames, overflowBytes: 0, parseErrors };
    }
  };
}

/**
 * The page picks the USB device (that needs a click), the background link opens it. Find the
 * granted port that matches the operator's choice by vendor/product id, else fall back to the
 * usual Arduino-first reconnect choice.
 */
export function matchGrantedPort(ports, info, vendorId = ARDUINO_VENDOR_ID) {
  if (!Array.isArray(ports) || ports.length === 0) return null;
  const infoOf = port => { try { return port?.getInfo?.() || {}; } catch (_) { return {}; } };
  if (info && Number.isFinite(info.usbVendorId)) {
    const exact = ports.find(port => {
      const candidate = infoOf(port);
      return candidate.usbVendorId === info.usbVendorId
        && (!Number.isFinite(info.usbProductId) || candidate.usbProductId === info.usbProductId);
    });
    if (exact) return exact;
  }
  return selectReconnectPort(ports, vendorId);
}

/**
 * Port to reopen automatically when the page loads: only an already-allowed Arduino (the IDS
 * controller), never some other serial device the browser was once allowed to use.
 */
export function pickAutoConnectPort(ports, vendorId = ARDUINO_VENDOR_ID) {
  if (!Array.isArray(ports)) return null;
  return ports.find(port => { try { return port?.getInfo?.().usbVendorId === vendorId; } catch (_) { return false; } }) || null;
}

/**
 * Decide from the page's last answer whether the screen is frozen, and whether the freeze has
 * lasted long enough that the controller should be stopped deliberately (once).
 */
export const PAGE_FROZEN_MIN_UNANSWERED_PINGS = 3;

/**
 * Frozen = pings that were actually sent have gone unanswered: at least 3 of them, the oldest at
 * least frozenAfterMs ago. Measuring from the oldest unanswered ping (not the last reply) means a
 * stall of the background link's own thread can never look like a frozen page — that false
 * positive once ran out the 10-minute stop on 2026-12-17.
 */
export function assessPageResponsiveness({ oldestUnansweredPingAt, unansweredPings = 0, now, connected, stopAlreadySent, frozenAfterMs = PAGE_FROZEN_AFTER_MS, stopAfterMs }) {
  const silentForMs = oldestUnansweredPingAt === null || oldestUnansweredPingAt === undefined ? 0 : Math.max(0, now - oldestUnansweredPingAt);
  const frozen = silentForMs >= frozenAfterMs && unansweredPings >= PAGE_FROZEN_MIN_UNANSWERED_PINGS;
  const shouldStop = frozen && connected === true && stopAlreadySent !== true
    && Number.isFinite(stopAfterMs) && stopAfterMs > 0 && silentForMs >= stopAfterMs;
  return { frozen, silentForMs, shouldStop };
}
