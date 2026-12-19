// Every fetch reply must be read or discarded. Chrome keeps a request (and its memory) alive until
// its body is consumed: the unread telemetry replies (~25 a minute) grew the IDS page by ~1 MB a
// minute until the tab crashed, on 2026-12-18 at 07:44 and again at 21:20, stopping the IDS.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { drainBody } from '../js/utils.js';

const JS_DIR = new URL('../js/', import.meta.url);
const READS = name => new RegExp(`(?:\\b${name}\\.(?:json|text|arrayBuffer|blob)\\(|drainBody\\(${name}\\))`);

test('drainBody reads the body and never throws', async () => {
  let read = false;
  await drainBody({ arrayBuffer: async () => { read = true; return new ArrayBuffer(0); } });
  assert.equal(read, true);
  await drainBody({ arrayBuffer: async () => { throw new TypeError('body used'); } });
  await drainBody(undefined);
});

test('every fetch response in js/ is read on every path', () => {
  const problems = [];
  for (const file of readdirSync(JS_DIR).filter(name => name.endsWith('.js'))) {
    const lines = readFileSync(new URL(file, JS_DIR), 'utf8').split(/\r?\n/);
    lines.forEach((line, index) => {
      const match = line.match(/const (\w+) = await fetch\(/);
      if (!match) return;
      const name = match[1];
      const rest = lines.slice(index + 1);
      if (!rest.some(other => READS(name).test(other))) {
        problems.push(`${file}:${index + 1} never reads ${name}'s body`);
        return;
      }
      // A failed-status exit must read the body first, unless it was already read above that line.
      rest.forEach((other, offset) => {
        if (!new RegExp(`!${name}\\.ok`).test(other)) return;
        const before = rest.slice(0, offset).join('\n');
        if (!READS(name).test(other) && !READS(name).test(before) && !/drainBody\(/.test(other)) {
          problems.push(`${file}:${index + offset + 2} leaves ${name}'s body unread when !ok`);
        }
      });
    });
  }
  assert.deepEqual(problems, []);
});
