/**
 * KI-Empfang (705): Begrüßung, Ziele, Rückkehr, Notiz, nichts Wörtliches im Log oder in der Datei.
 * Run with: node --test test/empfang.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const ordner = fs.mkdtempSync(path.join(os.tmpdir(), 'empfang-'));
process.env.EMPFANG_NOTIZEN = ordner;
delete process.env.ANRUF_SCHLUESSEL;
const { CallSession } = require('../lib/call-session');
const { offeneNotizen, handleEmpfang, begruessung, prompt, notizFelder, ZIEL_RE, _anrufe } = require('../lib/empfang');
const { probe } = require('../lib/empfang-probe');
const { sleep } = require('../lib/call-session');
test.after(() => fs.rmSync(ordner, { recursive: true, force: true }));

const device = { type: 'empfang', extension: '705', agent: 'http://a', person: 'Julian', voiceId: 'v' };
const NOTIZ = '{"zusammenfassung":"Möchte einen Termin.","dringend":false,"termin":{"titel":"Heizung","start":"2027-01-05T10:30:00+01:00"},"rueckruf":null}';

function aufbau({ saetze = [], antworten = [], pbx = {}, transfer }) {
  const f = { gesagt: [], ziele: [], fragen: [] };
  const dialog = Object.assign(new EventEmitter(), { destroy() {} });
  const bridge = {
    query: async (t, o) => {
      f.fragen.push({ t, o });
      if (/^Schreib Julian eine Notiz/.test(t)) return NOTIZ;
      if (/^\[Von der Anlage/.test(t)) return 'OK';
      const a = antworten.shift();
      if (a instanceof Error) throw a;
      return a;
    },
    endSession: async () => {}
  };
  const endpoint = Object.assign(new EventEmitter(), { uuid: 'e', api: async () => {}, play: async () => {} });
  const call = new CallSession({ endpoint, dialog, callUuid: 'c' + Math.random(), callerId: '+4976155500', pbxCaller: pbx,
    options: { claudeBridge: bridge }, device });
  call.say = async (t) => { if (call.active && !call.handedOff) f.gesagt.push(t); };
  call.speech = async (t) => t;
  call.listen = async () => { const s = saetze.shift(); if (s === undefined) { call.active = false; return null; } return typeof s === 'function' ? s() : s; };
  call.transfer = transfer || (async (z) => { f.ziele.push(z); });
  return { call, f, endpoint };
}
const notizen = () => fs.readdirSync(ordner).map(n => JSON.parse(fs.readFileSync(path.join(ordner, n), 'utf8')));
const leeren = () => fs.readdirSync(ordner).forEach(n => fs.unlinkSync(path.join(ordner, n)));

test('Begrüßung: Anwesenheit hören nur Bekannte, bei „nicht stören“ niemand', () => {
  const b = (o) => begruessung({ person: 'Julian', name: 'Romina', bekannt: true, ...o });
  assert.match(b({ da: 'home' }), /^Hallo Romina.*ist da.*Eins/);
  assert.match(b({ da: 'not_home' }), /nicht zu Hause/);
  for (const da of ['nicht_stoeren', 'unknown']) assert.doesNotMatch(b({ da }), /ist da:|zu Hause|schläft/);
  assert.strictEqual(b({ bekannt: false, name: '', da: 'home' }), 'Guten Tag, hier ist die KI-Assistentin von Julian. Wie kann ich Ihnen helfen?');
});

test('Anrede: Unbekannte und Firmen hören „Sie“ und den vollen Namen, Bekannte „du“', async () => {
  const d = { ...device, person_voll: 'Julian Wiche' };
  const hoeren = async (pbx) => {
    const { call, f } = aufbau({ pbx, saetze: [null, 'Julian bitte'], antworten: ['📞 VERBINDEN'] });
    await handleEmpfang(call, d);
    _anrufe.forEach(s => clearTimeout(s.timer)); _anrufe.clear();
    return f.gesagt.join(' ') + f.fragen[0].o.devicePrompt;
  };
  for (const pbx of [{ bekannt: '0' }, { bekannt: '0', firma: true }, { bekannt: '1', firma: true, name: 'Hausverwaltung', anwesenheit: 'julian=home' }]) {
    const t = await hoeren(pbx);
    assert.match(t, /^Guten Tag, hier ist die KI-Assistentin von Julian Wiche\./);
    assert.match(t, /Ich habe Sie nicht[\s\S]*Ich versuche, Julian Wiche zu erreichen[\s\S]*Sieze/);
    assert.doesNotMatch(t, /Duze|sag mir|Julian(?! Wiche)/);
  }
  const t = await hoeren({ bekannt: '1', name: 'Romina', anwesenheit: 'julian=home' });
  assert.match(t, /^Hallo Romina[\s\S]*Ich habe dich nicht[\s\S]*Duze/);
  assert.doesNotMatch(t, /Wiche|Sieze/);
});

test('Prompt verrät bei Unbekannten keine Anwesenheit, auch wenn die Anlage sie mitschickt', async () => {
  const { call, f } = aufbau({ pbx: { bekannt: '0', anwesenheit: 'julian=home' }, saetze: ['Hallo'], antworten: ['🗣️ VOICE_RESPONSE: Ja?'] });
  await handleEmpfang(call, device);
  assert.ok(f.fragen.every(q => !/ist da|zu Hause/.test(q.o.devicePrompt || '')));
});

test('Zielzeilen: nur allein in einer Zeile, nicht mitten im Satz', () => {
  for (const [t, z] of [['a\n📞 VERBINDEN', 'VERBINDEN'], ['📴 AUFLEGEN\n', 'AUFLEGEN'], ['PIEP', 'PIEP']]) assert.strictEqual(t.match(ZIEL_RE)[1], z);
  assert.strictEqual('Ich kann nicht DRINGEND sagen'.match(ZIEL_RE), null);
});

test('verbinden: fester Satz, Rückkehr setzt denselben Anruf fort, eine Notiz mit beiden Runden', async () => {
  await sleep(30);   // Notiz des vorigen Tests abwarten
  leeren();
  const pbx = { bekannt: '0', anrufId: 'x1' };
  const a = aufbau({ pbx, saetze: ['Ist Julian da? Hier Meier, wegen der Heizung.'], antworten: ['🗣️ VOICE_RESPONSE: Er ist im Bad.\n📞 VERBINDEN'] });
  await handleEmpfang(a.call, device);
  assert.strictEqual(offeneNotizen(), 1);              // Neustart muss warten
  assert.deepStrictEqual(a.f.ziele, ['verbinden']);
  assert.ok(!a.f.gesagt.some(t => /im Bad/.test(t)) && a.f.gesagt.includes('Ich versuche, Julian zu erreichen.'));
  assert.strictEqual(notizen().length, 0);

  const b = aufbau({ pbx: { ...pbx, nichtErreicht: '1' }, saetze: ['Dann Dienstag halb elf.'], antworten: ['🗣️ VOICE_RESPONSE: Ich richte es aus.\n📴 AUFLEGEN'] });
  await handleEmpfang(b.call, device);
  assert.match(b.f.gesagt[0], /gerade nicht/);
  assert.match(b.f.fragen.find(q => /Dienstag/.test(q.t)).o.devicePrompt, /Meier, wegen der Heizung/);
  assert.deepStrictEqual(b.f.ziele, ['ende']);
  await sleep(50);
  const n = notizen();
  assert.strictEqual(n.length, 1);
  assert.strictEqual(n[0].ergebnis, 'notiz');
  assert.strictEqual(n[0].termin.start, '2027-01-05T10:30:00+01:00');
  assert.strictEqual(n[0].zustimmung, null);
  assert.ok(!/Meier|halb elf/.test(JSON.stringify(n[0])));     // nichts Wörtliches in der Datei
  assert.strictEqual(_anrufe.size, 0);
  assert.strictEqual(offeneNotizen(), 0);
});

test('zweites Verbinden geht nicht mehr an die Anlage', async () => {
  const { call, f } = aufbau({ pbx: { bekannt: '0', nichtErreicht: '1' }, saetze: ['Nochmal bitte'], antworten: ['📞 DRINGEND'] });
  await handleEmpfang(call, device);
  assert.deepStrictEqual(f.ziele, []);
  assert.match(f.gesagt.at(-1), /gerade nicht/);
});

test('Taste 1 stellt mitten im Gespräch durch', async () => {
  const { call, f, endpoint } = aufbau({ pbx: { bekannt: '0' }, saetze: [async () => { endpoint.emit('dtmf', { dtmf: '1' }); await sleep(5); return null; }] });
  await handleEmpfang(call, device);
  assert.deepStrictEqual(f.ziele, ['durch']);
  _anrufe.forEach(s => clearTimeout(s.timer)); _anrufe.clear();
});

test('KI fällt aus → Piep statt Fehlertext', async () => {
  const { call, f } = aufbau({ pbx: { bekannt: '0' }, saetze: ['Hallo'], antworten: [new Error('timeout')] });
  await handleEmpfang(call, device);
  assert.deepStrictEqual(f.ziele, ['piep']);
  assert.strictEqual(f.gesagt.length, 1);
});

test('wer schweigt, wird verabschiedet und zählt als „kein Anliegen“', async () => {
  await sleep(30);
  leeren();
  const { call, f } = aufbau({ pbx: { bekannt: '0' }, saetze: [null, null, null] });
  await handleEmpfang(call, device);
  assert.deepStrictEqual(f.ziele, ['ende']);
  await sleep(50);
  assert.strictEqual(notizen()[0].ergebnis, 'kein_anliegen');
});

test('Notizfelder: ungültige Zeiten fallen weg, ganztags nur Datum, ohne Text Fehler', () => {
  const n = (j) => notizFelder('Hier: ' + JSON.stringify({ zusammenfassung: 'x', ...j }), '+491');
  assert.strictEqual(n({ termin: { start: '2027-01-05T10:30' } }).termin, null);
  assert.strictEqual(n({ termin: { start: '2027-01-05' } }).termin.ganztags, true);
  assert.deepStrictEqual(n({ rueckruf: { bis: 'bald' } }).rueckruf, { nummer: '+491', bis: null, worum: '' });
  assert.strictEqual(n({ rueckruf: { nummer: '+49 761 / 555-00' } }).rueckruf.nummer, '+4976155500');
  assert.throws(() => notizFelder('{}', ''));
  assert.match(prompt({ person: 'J', verlauf: [], nummer: '' }), /unterdrückt/);
});

test('Notiz geht mit Schlüssel und allen Feldern an HA, eine Probe nie', async (t) => {
  process.env.ANRUF_SCHLUESSEL = 'k';
  const posts = [];
  t.mock.method(require('axios'), 'post', async (u, n, o) => { posts.push({ u, n, o }); return {}; });
  try {
    for (const probe of [true, false]) {
      const { call } = aufbau({ pbx: { bekannt: '0' }, saetze: [null, null, null] });
      await handleEmpfang(call, { ...device, probe });
      await sleep(30);
    }
  } finally { delete process.env.ANRUF_SCHLUESSEL; }
  assert.strictEqual(posts.length, 1);
  assert.match(posts[0].u, /\/api\/anrufannahme\/notiz$/);
  assert.strictEqual(posts[0].o.headers['X-Anruf-Schluessel'], 'k');
  assert.deepStrictEqual(Object.keys(posts[0].n).sort(), ['beginn', 'bekannt', 'dauer', 'dringend', 'ergebnis', 'id', 'name', 'nummer', 'rueckruf', 'termin', 'ton', 'zusammenfassung', 'zustimmung']);
});

test('ohne Signaltöne; Denk-Satz nur, wenn die Antwort lange fehlt', async () => {
  const { call } = aufbau({});
  delete call.listen;
  const gespielt = [];
  call.play = async (u) => { gespielt.push(u); };
  call.audio = Object.assign(new EventEmitter(), { setCaptureEnabled() {}, waitForUtterance: async () => ({ audio: 'x' }) });
  call.options.whisperClient = { transcribe: async () => 'Hallo' };
  assert.strictEqual(await call.listen(), 'Hallo');
  assert.deepStrictEqual(gespielt, []);
  for (const [dauer, saetze] of [[5, []], [80, ['Moment']]]) {
    gespielt.length = 0;
    call.options.claudeBridge.query = async () => { await sleep(dauer); return 'ja'; };
    assert.strictEqual(await call.askClaude('a', 'x', { musik: false, denkNachMs: 40, thinkingPhrases: ['Moment'] }), 'ja');
    assert.deepStrictEqual(gespielt, saetze);
  }
});

test('Log enthält bei empfang keine Inhalte', () => {
  const { call } = aufbau({});
  assert.strictEqual(call.furLog('geheim'), '(6 Zeichen)');
});

test('Probe: Rückkehr nach dem Durchstellen, dann Ende, ein Mithören für alle Runden', async (t) => {
  leeren();
  const gesagt = [];
  const saetze = ['Julian bitte', 'Sag ihm Grüße'];
  const antworten = ['📞 VERBINDEN', '🗣️ VOICE_RESPONSE: Mach ich.\n📴 AUFLEGEN'];
  t.mock.method(CallSession.prototype, 'say', async function (x) { gesagt.push(x); });
  t.mock.method(CallSession.prototype, 'speech', async (x) => x);
  t.mock.method(CallSession.prototype, 'listen', async function () { await this.startListening(); return saetze.shift(); });
  let forks = 0;
  await probe({ endpoint: Object.assign(new EventEmitter(), { uuid: 'e', api: async () => {}, play: async (x) => { gesagt.push(x); },
    forkAudioStart: async () => { if (++forks > 1) throw new Error('-ERR Operation Failed'); } }),
    dialog: Object.assign(new EventEmitter(), { destroy() { assert.fail('Leitung bleibt bis zum Schluss'); } }), device, namen: ['romina'],
    options: { wsPort: 1, audioForkServer: { expectSession: async () => new EventEmitter() }, ttsService: { generateSpeech: async (x) => x }, claudeBridge: { endSession: async () => {},
      query: async (x) => (/^Schreib/.test(x) ? NOTIZ : /^\[Von/.test(x) ? 'OK' : antworten.shift()) } } });
  const alles = gesagt.join('\n');
  assert.match(alles, /Hallo Romina[\s\S]*Ich versuche[\s\S]*klingeln[\s\S]*Ich erreiche Julian gerade nicht[\s\S]*Mach ich[\s\S]*alle Proben/);
  assert.strictEqual(forks, 1);
});
