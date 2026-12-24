'use strict';
// Julian 22.12.: Auflegen während der Wartemusik → die voice-app ruft mit der Antwort zurück (700/701/703).
const test = require('node:test');
const assert = require('node:assert');
const { CallSession, autoCallbackAllowed } = require('../lib/call-session');
const watch = require('../lib/callback-watch');

test('wer darf automatisch zurückgerufen werden', () => {
  assert.strictEqual(autoCallbackAllowed({ extension: '703' }, { ext: '502' }, '502'), true);
  assert.strictEqual(autoCallbackAllowed({ extension: '701', type: 'host' }, { ext: '601' }, '601'), true);
  assert.strictEqual(autoCallbackAllowed({ extension: '700' }, {}, '401'), true);
  assert.strictEqual(autoCallbackAllowed({ extension: '704', type: 'guest' }, { ext: '502' }, '502'), false);
  assert.strictEqual(autoCallbackAllowed({ extension: '944', after_hangup: false }, { ext: '502' }, '502'), false);
  assert.strictEqual(autoCallbackAllowed({ extension: '703' }, { extern: 'julian' }, '01701234567'), false);
  assert.strictEqual(autoCallbackAllowed({ extension: '703' }, {}, 'stg-ernst'), false);
  assert.strictEqual(autoCallbackAllowed({ extension: '703' }, {}, '01701234567'), false);
});

function session(answer) {
  const asked = [];
  const s = Object.create(CallSession.prototype);
  Object.assign(s, { device: { extension: '703' }, pbxCaller: { ext: '502' }, callerId: '502', callUuid: 'c1',
    usedApis: new Set(), autoCallback: true,
    options: { claudeBridge: { query: async (t, o) => { asked.push(o.devicePrompt); return answer; } } } });
  return { s, asked };
}

test('Rückruf mit der Antwort, genau einer, mit zweitem Versuch', async () => {
  watch._reset();
  const placed = [];
  watch.setup({ placeCall: async (w) => { placed.push(w); return null; }, haGet: async () => '' });
  const { s, asked } = session('🗣️ VOICE_RESPONSE: Das Licht im Esszimmer ist an.');
  await s.finishAfterHangup('http://x', 'Mach das Licht an', {});
  assert.match(asked[0], /ruft ihn gleich zurück/);
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(placed.length, 1);
  assert.strictEqual(placed[0].to, '502');
  assert.strictEqual(placed[0].conversation, true);
  assert.strictEqual(placed[0].retries, 1);
  assert.match(placed[0].message, /Du hattest aufgelegt\. Das Licht im Esszimmer ist an\./);
  watch._reset();
});

test('eigene Rückruf-Ansage je Figur (callback_intro)', async () => {
  watch._reset();
  const placed = [];
  watch.setup({ placeCall: async (w) => { placed.push(w); return null; }, haGet: async () => '' });
  const { s } = session('🗣️ VOICE_RESPONSE: Das Licht ist an.');
  s.device.callback_intro = 'Hier ist die Hausmeisterei, du hattest aufgelegt.';
  await s.finishAfterHangup('http://x', 'Mach das Licht an', {});
  await new Promise(r => setTimeout(r, 20));
  assert.strictEqual(placed[0].message, 'Hier ist die Hausmeisterei, du hattest aufgelegt. Das Licht ist an.');
  watch._reset();
});

test('Modell setzt selbst ⏰ RÜCKRUF → kein zweiter Anruf', async () => {
  watch._reset();
  const { s } = session('🗣️ VOICE_RESPONSE: ok\n⏰ RÜCKRUF: {"an":"","in_minuten":5,"ansage":"Wäsche fertig"}');
  await s.finishAfterHangup('http://x', 'Ruf mich in 5 Minuten an', {});
  assert.strictEqual(watch.watches.size, 1);
  assert.strictEqual([...watch.watches.values()][0].message, 'Wäsche fertig');
  watch._reset();
});

test('Fehler → kurzer Rückruf mit Hinweis', async () => {
  watch._reset();
  const placed = [];
  watch.setup({ placeCall: async (w) => { placed.push(w); return null; }, haGet: async () => '' });
  const { s } = session('');
  await s.callBackWithAnswer(null, 'http://x', 'Mach was Langes', { error: new Error('timeout of 120000ms exceeded') });
  await new Promise(r => setTimeout(r, 20));
  assert.match(placed[0].message, /zu lange gedauert/);
  watch._reset();
});

test('nicht angenommen → ein weiterer Versuch nach 2 min, dann Schluss', async () => {
  watch._reset();
  watch.setup({ placeCall: async () => 'id1', haGet: async () => '',
    callStatus: async () => ({ state: 'FAILED', answeredAt: null }) });
  const w = { id: 'a', to: '502', message: 'x', device: '703', conversation: true, context: '', retries: 1 };
  await watch.retryIfUnanswered(w, 'id1', 1);
  const again = [...watch.watches.values()];
  assert.strictEqual(again.length, 1);
  assert.strictEqual(again[0].retries, 0);
  assert.ok(again[0].due - Date.now() > 100000);
  watch._reset();
});

test('Zwischenansagen über 10 Minuten: 20 s, +40 s, dann alle 3 min', () => {
  const { waitNoticeDelay } = require('../lib/call-session');
  const delays = [0, 1, 2, 3].map(waitNoticeDelay);
  assert.deepStrictEqual(delays, [20000, 40000, 180000, 180000]);
  let t = 0, n = 0;
  while (t + waitNoticeDelay(n) <= 600000) { t += waitNoticeDelay(n); n++; }
  assert.ok(n <= 5, 'höchstens 5 Ansagen in 10 Minuten, waren ' + n);
});

test('701 hat 600 s Zeit (Telefonbuch)', () => {
  const yml = require('fs').readFileSync(require('path').join(__dirname, '../../docker-compose.yml'), 'utf8');
  const block = yml.slice(yml.indexOf('"701":'), yml.indexOf('"702":'));
  assert.match(block, /timeout: 600/);
});
