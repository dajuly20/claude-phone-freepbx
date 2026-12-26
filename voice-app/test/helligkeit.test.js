'use strict';
// Julian 24.12.: nach „Licht aus“ 4 s auf zwei Ziffern warten (10 = 10 %), sonst auflegen; Weitersprechen geht normal.
process.env.TON_PAUSE_MS = '0';
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('events');
const { CallSession } = require('../lib/call-session');

async function lauf(eingabe) {
  const gefragt = []; const warten = [];
  const call = new CallSession({ endpoint: { on() {}, uuid: 'u', play: async () => {}, api: async () => {} },
    dialog: Object.assign(new EventEmitter(), { destroy() {} }), callUuid: 'u', callerId: '502', options: {}, device: { extension: '703' } });
  const saetze = ['Licht in der Küche aus', eingabe.sprache, null];
  call.audio = new EventEmitter();
  call.say = async () => {};
  call.transfer = async (z) => { gefragt.push('-> ' + z); };
  call.listen = async (o) => {
    warten.push(o.noSpeechMs);
    call.lastListenSilent = false;
    if (warten.length === 2) for (const t of eingabe.tasten || []) assert.ok(call.taste(t));
    const s = saetze.shift() || null;
    call.lastListenSilent = !s;
    return s;
  };
  call.askClaude = async (_url, text) => { gefragt.push(text); return 'ok'; };
  await call.converse('http://x', { callbacks: false, menuTarget: '7', onResponse: async () => (gefragt.length === 1 ? 'helligkeit' : 'stop') });
  return { gefragt: gefragt.slice(1), warten, call };
}

test('zwei Ziffern werden zum Auftrag, 99 = voll, 00 = aus', async () => {
  for (const [z, re] of [['10', /auf 10 Prozent/], ['05', /auf 5 Prozent/], ['99', /auf 100 Prozent/], ['00', /Licht aus\./]]) {
    const { gefragt, warten } = await lauf({ tasten: z.split('') });
    assert.strictEqual(warten[1], 4000);
    assert.match(gefragt[0], re);
  }
});

test('ohne Eingabe auflegen, 0 allein = Menü, Sprechen läuft normal weiter', async () => {
  const still = await lauf({});
  assert.deepStrictEqual(still.gefragt, []);
  assert.strictEqual(still.call.endReason, 'silence');
  assert.deepStrictEqual((await lauf({ tasten: ['0'] })).gefragt, ['-> 7']);
  assert.deepStrictEqual((await lauf({ sprache: 'Und im Flur auch' })).gefragt, ['Und im Flur auch']);
});

test('außerhalb des Fensters bleiben Tasten Menü-Tasten; zweite Ziffer beendet das Warten sofort', () => {
  const call = new CallSession({ endpoint: { on() {} }, dialog: { on() {} }, callUuid: 'u', options: {}, device: {} });
  assert.strictEqual(call.taste('0'), false);
  call.audio = new EventEmitter(); let cancel = 0; call.audio.on('cancel', () => { cancel++; });
  call.ziffern = '';
  assert.strictEqual(call.taste('*'), false);
  call.taste('4'); assert.strictEqual(cancel, 0);
  call.taste('0'); assert.strictEqual(cancel, 1);
});
