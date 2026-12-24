/**
 * Callback watch: call only on a change INTO the wanted value.
 * Run with: node --test test/callback-watch.test.js
 */
const test = require('node:test');
const assert = require('assert');
const cw = require('../lib/callback-watch');

function setupFake(seq) {
  const calls = [];
  let i = 0;
  cw._reset();
  cw.setup({ haGet: async () => seq[Math.min(i++, seq.length - 1)], placeCall: async (w) => { calls.push(w); } });
  return calls;
}
const flush = () => new Promise(r => setTimeout(r, 0));

test('already matching at start: waits for leave + return', async () => {
  const calls = setupFake(['cleaning', 'cleaning', 'washing pads', 'cleaning']);
  cw.add({ entity: 'vacuum.stroborobo', values: 'cleaning', to: '502', message: 'los' });
  await flush();                 // baseline: cleaning (not armed)
  await cw.pollAll();            // cleaning → no call
  assert.strictEqual(calls.length, 0);
  await cw.pollAll();            // washing pads → armed
  await cw.pollAll();            // cleaning → call
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].to, '502');
  assert.strictEqual(cw.watches.size, 0);
  cw._reset();
});

test('change from docked to cleaning calls once; validation', async () => {
  const calls = setupFake(['docked', 'cleaning', 'cleaning']);
  cw.add({ entity: 'vacuum.stroborobo', values: ['Cleaning', 'segment_cleaning'], to: '502', message: 'los' });
  await flush();
  await cw.pollAll();
  await cw.pollAll();
  assert.strictEqual(calls.length, 1);
  assert.throws(() => cw.add({ entity: 'bad', values: 'x', to: '502', message: 'm' }), /entity/);
  assert.throws(() => cw.add({ entity: 'vacuum.x', values: 'x', to: 'abc', message: 'm' }), /to/);
  cw._reset();
});

test('expired watch is dropped without call', async () => {
  const calls = setupFake(['docked', 'cleaning']);
  const w = cw.add({ entity: 'vacuum.stroborobo', values: 'cleaning', to: '502', message: 'los', hours: 1 });
  await flush();
  w.expires = Date.now() - 1;
  await cw.pollAll();
  assert.strictEqual(calls.length, 0);
  assert.strictEqual(cw.watches.size, 0);
  cw._reset();
});

test('timer callback fires when due; any number allowed', async () => {
  const calls = setupFake(['x']);
  const w = cw.add({ to: '0761 12345', message: 'Erinnerung', minutes: 10 });
  assert.strictEqual(w.to, '076112345');
  await cw.pollAll();
  assert.strictEqual(calls.length, 0);
  w.due = Date.now() - 1;
  await cw.pollAll();
  assert.strictEqual(calls.length, 1);
  assert.throws(() => cw.add({ to: '+49 170 1234567', message: 'm', minutes: 99999 }), /7 Tage/);
  assert.throws(() => cw.add({ to: '502', message: 'm' }), /entity oder minutes/);
  cw._reset();
});

test('⏰ RÜCKRUF lines from any agent are scheduled, default number = caller', () => {
  setupFake(['x']);
  const { scheduleCallbacks } = require('../lib/call-session');
  const r = scheduleCallbacks([
    '🗣️ VOICE_RESPONSE: Mach ich.',
    '⏰ RÜCKRUF: {"in_minuten":10,"ansage":"Zehn Minuten sind um."}',
    '⏰ RÜCKRUF: {"an":"24","um":"19:30","ansage":"Julian lässt ausrichten: Essen ist fertig."}',
    '⏰ RÜCKRUF: {"an":"24","ansage":"ohne Zeit"}'
  ].join('\n'), { callerId: '502', device: '700' });
  assert.strictEqual(r.ok, 2);
  assert.strictEqual(r.failed.length, 1);
  const tos = [...cw.watches.values()].map(w => w.to).sort();
  assert.deepStrictEqual(tos, ['24', '502']);
  cw._reset();
});

test('Neustart: gespeicherte Rückrufe kommen wieder, Überfälliges höchstens 30 min und nie nachts, jeder nur einmal', async () => {
  const fs = require('fs');
  const file = require('path').join(fs.mkdtempSync(require('path').join(require('os').tmpdir(), 'cw-')), 'callbacks.json');
  const tag = Date.parse('2026-12-24T12:00:00Z');
  const nacht = Date.parse('2026-12-24T23:00:00Z');
  const min = 60000;
  let calls = setupFake(['docked']);
  cw.restore(file, tag, 0);                      // noch keine Datei
  cw.add({ to: '502', message: 'später', minutes: 60 });
  cw.add({ to: '500', message: 'robo', entity: 'vacuum.stroborobo', values: 'cleaning' });
  await flush();
  assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);

  calls = setupFake(['cleaning', 'cleaning']);   // Neustart; inzwischen ist der Staubsauger losgefahren
  cw.restore(file, Date.now(), 0);
  assert.deepStrictEqual([...cw.watches.values()].map(w => w.message).sort(), ['robo', 'später']);
  await cw.pollAll();
  assert.deepStrictEqual(calls.map(w => w.message), ['robo']);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file)).map(w => w.message), ['später']);

  const alt = (t) => fs.writeFileSync(file, JSON.stringify([10, 40].map(m => ({ id: 'x' + m, to: '502', message: m + ' min', due: t - m * min, expires: t }))));
  alt(tag);
  calls = setupFake(['x']);
  cw.restore(file, tag, 0);
  assert.deepStrictEqual([...cw.watches.keys()], ['x10']);
  const w = cw.watches.get('x10');
  w.due = Date.now() - 1;
  await Promise.all([cw.checkOne(w), cw.checkOne(w)]);
  assert.strictEqual(calls.length, 1);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(file)), []);

  alt(nacht);
  setupFake(['x']);
  cw.restore(file, nacht, 0);
  assert.strictEqual(cw.watches.size, 0);

  fs.writeFileSync(file, '{kaputt');
  setupFake(['x']);
  cw.restore(file, tag, 0);
  assert.strictEqual(cw.watches.size, 0);
  assert.ok(fs.existsSync(file + '.defekt'));
  cw._reset();
  fs.rmSync(require('path').dirname(file), { recursive: true });
});
