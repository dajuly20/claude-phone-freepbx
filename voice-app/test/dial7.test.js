/**
 * dial7 für Agenten (Standort-Freigabe). Run with: node --test test/dial7.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { EventEmitter } = require('events');
const dial7 = require('../lib/dial7');

function fakeClient(answer) {
  const c = new EventEmitter();
  c.published = [];
  c.subscribe = (topic, cb) => { c.sub = topic; cb(); };
  c.unsubscribe = () => {};
  c.publish = (topic, payload) => {
    c.published.push({ topic, msg: JSON.parse(payload) });
    if (answer) setTimeout(() => c.emit('message', c.sub, Buffer.from(JSON.stringify(answer))), 5);
  };
  return c;
}

test('dial7: 51 für den Anrufer, Antwort von HA', async () => {
  const c = fakeClient({ ok: true, code: '51', text: 'Dein Standort ist jetzt freigegeben.' });
  const r = await dial7.send({ digits: '51', caller: '403' }, { client: c });
  assert.strictEqual(c.published[0].topic, 'pbx2026/dial7');
  assert.strictEqual(c.published[0].msg.digits, '51');
  assert.strictEqual(c.published[0].msg.caller, '403');
  assert.strictEqual(c.sub, 'pbx2026/antwort/' + c.published[0].msg.call_id);
  assert.deepStrictEqual(r, { ok: true, code: '51', text: 'Dein Standort ist jetzt freigegeben.' });
});

test('dial7: andere Ziffern und ohne Anrufer abgelehnt', async () => {
  const c = fakeClient(null);
  await assert.rejects(dial7.send({ digits: '76', caller: '403' }, { client: c }), /nicht erlaubt/);
  await assert.rejects(dial7.send({ digits: '51', caller: '' }, { client: c }), /Anrufer unbekannt/);
  assert.strictEqual(c.published.length, 0);
});

test('dial7: keine Antwort → timeout', async () => {
  const r = await dial7.send({ digits: '5', caller: '403' }, { client: fakeClient(null), timeoutMs: 20 });
  assert.strictEqual(r.timeout, true);
});
