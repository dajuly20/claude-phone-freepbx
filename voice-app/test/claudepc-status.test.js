/**
 * Laptop-Status → MQTT pbx2026/claudepc/status (retained).
 * Run with: node --test test/claudepc-status.test.js
 */
const test = require('node:test');
const assert = require('assert');
const status = require('../lib/claudepc-status');

test('ready → online, sonst offline; retained publiziert', async () => {
  assert.strictEqual((await status.statusFor({}, async () => ({ state: 'ready' }))).status, 'online');
  assert.strictEqual((await status.statusFor({}, async () => ({ state: 'up-no-claude' }))).status, 'offline');
  assert.strictEqual((await status.statusFor({}, async () => { throw new Error('x'); })).status, 'offline');

  const sent = [];
  const client = { publish: (t, m, o) => sent.push({ t, m: JSON.parse(m), o }) };
  const stop = status.start({ name: 'Julians Rechner' }, { client, check: async () => ({ state: 'ready' }) });
  await new Promise(r => setTimeout(r, 10));
  stop();
  assert.strictEqual(sent[0].t, 'pbx2026/claudepc/status');
  assert.strictEqual(sent[0].m.status, 'online');
  assert.ok(sent[0].m.ts);
  assert.strictEqual(sent[0].o.retain, true);
});
