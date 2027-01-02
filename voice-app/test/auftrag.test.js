/**
 * Auftragsanrufe: Nummernsperre, Anmeldung, Gespräch bis zum Protokoll (ohne echte Leitung).
 * Run with: node --test test/auftrag.test.js
 */
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const http = require('node:http');
const express = require('express');
process.env.OUTBOUND_TOKEN = 'geheim';
delete process.env.OUTBOUND_COUNTRIES;
const { gesperrt, VORBEREITUNG } = require('../lib/auftrag');
const tts = require('../lib/tts-service');
const { router, setupRoutes } = require('../lib/outbound-routes');
const { initiateOutboundCall } = require('../lib/outbound-handler');

test('Nummernsperre', () => {
  for (const n of ['502', '013', '228', '20', '8310', '77927', '+4976112345', '076112345', '+4917012345678',
    '004976112345', '08001110111', '09061234567']) assert.strictEqual(gesperrt(n), null, n);
  for (const n of ['110', '112', '0110', '0112', '115', '116117', '11833', '0900123456', '+49900123456', '0049900123456',
    '01805123456', '01371234567', '0190123456', '0700123456', '01033076112345', '0118999', '+43123456789',
    '0043123456789', '+490900123456']) assert.ok(gesperrt(n), n);
  process.env.OUTBOUND_COUNTRIES = '49, 43';
  assert.strictEqual(gesperrt('+43123456789'), null);
  assert.ok(gesperrt('+41123456789'));
  delete process.env.OUTBOUND_COUNTRIES;
});

test('Sperre greift auch direkt beim Wählen', async () => {
  await assert.rejects(initiateOutboundCall({}, { createEndpoint: () => assert.fail('gewählt') }, { to: '0900123456' }), /gesperrt/);
});

/** voice-app mit nachgebauter Leitung; saetze = was das Gegenüber sagt, antworten = Claude (Error = Ausfall) */
async function aufbau(t, { saetze = [], antworten = [], besetzt } = {}) {
  const f = { gesprochen: [], gewaehlt: [], fragen: [], vorbereitet: [], einspruch: [], aufgelegt: 0 };
  t.mock.method(tts, 'generateSpeech', async (text) => text);
  const endpoint = Object.assign(new EventEmitter(), {
    uuid: 'ep', local: { sdp: 'x' }, modify: async () => {}, destroy: async () => {}, api: async () => {},
    forkAudioStart: async () => {}, forkAudioStop: async () => {}, play: async (u) => { f.gesprochen.push(u); }
  });
  const dialog = Object.assign(new EventEmitter(), { remote: { sdp: 'y' }, destroy: async () => { f.aufgelegt++; } });
  f.dialog = dialog;
  const session = {
    setCaptureEnabled() {}, forceFinalize() {},
    waitForUtterance: async (o) => {
      f.einspruch.push(o.noSpeechMs);
      if (!saetze.length) throw new Error('Timed out');
      const s = saetze.shift();
      return { audio: await s, reason: 'test' };
    }
  };
  setupRoutes({
    srf: { createUAC: async (uri, o) => { f.gewaehlt.push({ uri, o }); if (besetzt) throw Object.assign(new Error('x'), { status: 486 }); return dialog; } },
    mediaServer: { createEndpoint: async () => endpoint },
    deviceRegistry: { get: (e) => (e === '700' ? { name: 'Vermittlung', extension: '700', authId: '700', password: 'p',
      agent: 'http://werkzeuge', agent_wg: 'http://wg', prompt: 'Fräulein' } : null) },
    audioForkServer: { expectSession: async () => session },
    whisperClient: { transcribe: async (a) => a },
    claudeBridge: {
      query: async (text, o) => {
        if (text === VORBEREITUNG) { f.vorbereitet.push(o); return 'OK'; }
        f.fragen.push({ text, o }); const a = antworten.shift(); if (a instanceof Error) throw a; return a;
      },
      endSession: async () => {}
    },
    ttsService: tts
  });
  const app = express();
  app.use(express.json());
  app.use('/api', router);
  const server = http.createServer(app).listen(0, '127.0.0.1');
  await new Promise(r => server.once('listening', r));
  t.after(() => server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/api';
  f.post = (body, token = 'geheim') => fetch(url + '/outbound-call', { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) } });
  f.telegram = (pfad, body, token = 'ha') => fetch(url + '/auftrag/' + pfad, { method: 'POST', body: JSON.stringify(body),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token } });
  f.get = async (pfad, token = 'geheim') =>
    (await fetch(url + pfad, { headers: token ? { Authorization: 'Bearer ' + token } : {} })).json();
  f.ende = async (id) => {
    for (let i = 0; i < 200; i++) {
      const d = (await f.get('/call/' + id)).data;
      if (['COMPLETED', 'FAILED'].includes(d.state)) return d;
      await new Promise(r => setTimeout(r, 25));
    }
    assert.fail('Anruf endet nicht');
  };
  return f;
}
const AUFTRAG = { to: '076112345', mode: 'auftrag', message: 'Ich möchte einen Tisch reservieren.',
  auftrag: 'Tisch für zwei, heute 19 Uhr', auftraggeber: 'Julian' };

test('ohne Token, mit Sondernummer oder ohne Auftrag wird nicht gewählt', async (t) => {
  const f = await aufbau(t);
  assert.strictEqual((await f.post(AUFTRAG, null)).status, 401);
  assert.strictEqual((await f.post(AUFTRAG, 'falsch')).status, 401);
  assert.strictEqual((await f.post({ ...AUFTRAG, to: '0900123456' })).status, 403);
  assert.strictEqual((await f.post({ to: '0900123456', message: 'x' }, null)).status, 403);
  assert.strictEqual((await f.post({ ...AUFTRAG, auftrag: '' })).status, 400);
  assert.strictEqual((await f.post({ ...AUFTRAG, maxMinuten: 99 })).status, 400);
  delete process.env.OUTBOUND_TOKEN;
  assert.strictEqual((await f.post(AUFTRAG, 'undefined')).status, 401);
  process.env.OUTBOUND_TOKEN = 'geheim';
  assert.deepStrictEqual(f.gewaehlt, []);
});

test('Auftrag: KI-Hinweis, Dienst ohne Werkzeuge, Protokoll, auflegen', async (t) => {
  const f = await aufbau(t, { saetze: ['Für wie viele Personen?', 'Ist notiert.'], antworten: [
    '🗣️ VOICE_RESPONSE: Für zwei, um 19 Uhr.', '🗣️ VOICE_RESPONSE: Danke, bis heute Abend. 📴 AUFLEGEN'] });
  const { callId } = await (await f.post(AUFTRAG)).json();
  const d = await f.ende(callId);
  assert.strictEqual(d.state, 'COMPLETED');
  assert.deepStrictEqual(d.protokoll.map(p => p.wer), ['assistent', 'gegenüber', 'assistent', 'gegenüber', 'assistent']);
  assert.match(d.protokoll[0].text, /KI-Telefonassistentin von Julian.*mit\. Ich möchte einen Tisch/);
  assert.strictEqual(d.protokoll[2].text, 'Für zwei, um 19 Uhr.');
  assert.strictEqual(d.protokoll[4].text, 'Danke, bis heute Abend.');   // Marke nicht mitsprechen
  assert.strictEqual(f.fragen.length, 2);                       // kein Vorab-Prompt, der das Gegenüber zum Nutzer macht
  assert.deepStrictEqual(f.vorbereitet.map(o => [o.callId, o.apiUrl]), [[callId, 'http://127.0.0.1:3404']]);
  assert.deepStrictEqual(f.einspruch, [0, 0, 3000]);            // nach dem Abschied nur kurz zuhören
  assert.strictEqual(f.fragen[0].o.apiUrl, 'http://127.0.0.1:3404');
  assert.match(f.fragen[0].o.devicePrompt, /Tisch für zwei, heute 19 Uhr/);
  assert.strictEqual(f.fragen[0].o.strict, true);
  assert.ok(f.fragen.every(q => q.o.effort === 'low'));
  assert.ok(!f.gesprochen.some(g => /beep|hold|warten/.test(g)), 'keine Pieptöne, keine Wartemusik');
  assert.strictEqual(f.aufgelegt, 1);
  assert.strictEqual((await f.get('/call/' + callId, null)).data.protokoll, undefined);
  assert.ok(!JSON.stringify(await f.get('/calls')).includes('19 Uhr'));
});

test('Widerspruch nach dem Abschied: Gespräch geht weiter', async (t) => {
  const f = await aufbau(t, { saetze: ['Ja, 20 Uhr geht.', 'Moment, doch nicht.', 'Tschüss'], antworten: [
    '🗣️ VOICE_RESPONSE: Danke, auf Wiederhören.\n📴 AUFLEGEN', '🗣️ VOICE_RESPONSE: Oh, was passt Ihnen denn?\n📴 AUFLEGEN'] });
  const { callId } = await (await f.post(AUFTRAG)).json();
  const d = await f.ende(callId);
  assert.deepStrictEqual(d.protokoll.slice(3).map(p => p.text), ['Moment, doch nicht.', 'Oh, was passt Ihnen denn?', 'Tschüss']);
});

test('Ausfall von Claude: kein Fehlertext am Telefon, steht im Protokoll', async (t) => {
  const f = await aufbau(t, { saetze: ['Ja bitte?'], antworten: [new Error('ECONNREFUSED')] });
  const { callId } = await (await f.post(AUFTRAG)).json();
  const d = await f.ende(callId);
  assert.match(d.protokoll.at(-1).text, /Abgebrochen: ECONNREFUSED/);
  assert.ok(!f.gesprochen.some(g => /ECONN|api-server/.test(g)));
});

test('niemand spricht: nach der zweiten Stille aufgelegt', async (t) => {
  const f = await aufbau(t);
  const { callId } = await (await f.post(AUFTRAG)).json();
  const d = await f.ende(callId);
  assert.match(d.protokoll.at(-1).text, /Niemand hat gesprochen/);
  assert.strictEqual(f.gesprochen.filter(g => /sind Sie noch da/.test(g)).length, 1);
});

test('Zeitlimit legt auf', async (t) => {
  const echt = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...a) => echt(fn, ms === 60000 ? 1500 : ms, ...a));
  const f = await aufbau(t, { saetze: [new Promise(() => {})] });
  const { callId } = await (await f.post({ ...AUFTRAG, maxMinuten: 1 })).json();
  const d = await f.ende(callId);
  assert.strictEqual(d.reason, 'zeitlimit');
  assert.strictEqual(f.aufgelegt, 1);
});

test('conversation bleibt wie bisher: Vorab-Prompt, Pieptöne, kein Protokoll', async (t) => {
  const f = await aufbau(t, { saetze: ['tschüss'], antworten: ['ok'] });
  const { callId } = await (await f.post({ to: '502', message: 'Backup fertig', mode: 'conversation', device: '700' }, null)).json();
  const d = await f.ende(callId);
  assert.strictEqual(d.protokoll, undefined);
  assert.match(f.fragen[0].text, /Backup fertig/);
  assert.strictEqual(f.fragen[0].o.apiUrl, 'http://wg');
  assert.ok(f.gesprochen.some(g => /ready-beep/.test(g)));
});

test('Sprechtext ohne VOICE_RESPONSE-Marke: ganzer Text, sonst fehlt die Rückfrage', () => {
  const { auftragSprechtext } = require('../lib/conversation-loop');
  assert.strictEqual(auftragSprechtext('Vielen Dank! 20 Uhr, zwei Personen. Stimmt das so?\n\n🎯 COMPLETED: Tisch'),
    'Vielen Dank! 20 Uhr, zwei Personen. Stimmt das so?');
  assert.strictEqual(auftragSprechtext('🗣️ VOICE_RESPONSE: Auf Wiederhören!\n📴 AUFLEGEN'), 'Auf Wiederhören!');
});

test('Mitschnitt ausgehend: Hinweis, eigene Id, Aufnahme, bei Widerspruch gelöscht', async (t) => {
  const mitschnitt = require('../lib/mitschnitt');
  const { offeneNotizen } = require('../lib/empfang');
  const ordner = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'auftrag-'));
  Object.assign(process.env, { MITSCHNITT_SSH: 'a@b', ANRUF_SCHLUESSEL: 'k', EMPFANG_NOTIZEN: ordner });
  t.after(() => {
    for (const k of ['MITSCHNITT_SSH', 'ANRUF_SCHLUESSEL', 'EMPFANG_NOTIZEN']) delete process.env[k];
    require('node:fs').rmSync(ordner, { recursive: true });
  });
  t.mock.method(mitschnitt, 'pause', async () => {});
  const ssh = [], posts = [];
  t.mock.method(mitschnitt, 'ssh', async (b, id) => { ssh.push([b, id]); throw Object.assign(new Error('läuft noch'), { code: 3 }); });
  t.mock.method(require('axios'), 'post', async (u, n) => { posts.push(n); return {}; });
  const NOTIZ = '{"zusammenfassung":"Tisch ist reserviert."}';
  for (const [satz, zustimmung, befehle] of [['Ja, geht.', 'hinweis', Array(5).fill('holen')], ['Bitte keine Aufnahme.', undefined, ['loeschen']]]) {
    ssh.length = posts.length = 0;
    const f = await aufbau(t, { saetze: [satz], antworten: ['🗣️ VOICE_RESPONSE: Danke.\n📴 AUFLEGEN', NOTIZ] });
    const signale = [];
    f.dialog.request = async (q) => { signale.push(q.headers.Record + '@' + f.gesprochen.length); return { status: 200 }; };
    const { callId } = await (await f.post(AUFTRAG)).json();
    const d = await f.ende(callId);
    for (let i = 0; i < 100 && (offeneNotizen() || !posts.length); i++) await new Promise(r => setTimeout(r, 20));
    assert.match(d.protokoll[0].text, /von Julian\. Der Anruf wird aufgezeichnet\. Ich möchte/);
    assert.strictEqual(f.gewaehlt[0].o.headers['X-PBX-Aufnahme-Id'], callId);
    assert.ok(/^on@[1-9]/.test(signale[0]), 'erst nach der Ansage');
    assert.strictEqual(signale.length, zustimmung ? 1 : 2);
    assert.deepStrictEqual(ssh, befehle.map(b => [b, callId]));
    assert.deepStrictEqual([posts[0].richtung, posts[0].nummer, posts[0].zustimmung?.art, posts[0].ton], ['aus', '+4976112345', zustimmung, false]);
  }
  const f = await aufbau(t, { saetze: ['Ja'], antworten: ['📴 AUFLEGEN'] });     // intern nimmt die Anlage nicht auf
  const d = await f.ende((await (await f.post({ ...AUFTRAG, to: '601' })).json()).callId);
  assert.doesNotMatch(d.protokoll[0].text, /aufgezeichnet/);
  assert.strictEqual(f.gewaehlt[0].o.headers['X-PBX-Aufnahme-Id'], undefined);
});

test('Telegram: Entwurf wählt nicht, Start genau einmal, Ergebnis immer als Notiz', async (t) => {
  const { offeneNotizen } = require('../lib/empfang');
  const fs = require('node:fs');
  const ordner = fs.mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'telegram-'));
  Object.assign(process.env, { ANRUF_SCHLUESSEL: 'k', EMPFANG_NOTIZEN: ordner });
  t.after(() => {
    for (const k of ['AUFTRAG_TOKEN_SHA256', 'AUFTRAG_VON', 'ANRUF_SCHLUESSEL', 'EMPFANG_NOTIZEN']) delete process.env[k];
    fs.rmSync(ordner, { recursive: true });
  });
  const posts = [];
  t.mock.method(require('axios'), 'post', async (u, n) => { posts.push(n); return {}; });
  const text = 'Ruf 0761 / 123-45 an und frag, ob sie morgen offen haben';
  const KI = (mehr) => JSON.stringify({ nummer: '076112345', name: 'Laden', auftrag: 'Öffnungszeit erfragen', anliegen: 'Haben Sie morgen offen?', frage: '', ...mehr });

  let f = await aufbau(t);
  assert.strictEqual((await f.telegram('entwurf', { text })).status, 401, 'ohne hinterlegten Wert gesperrt');
  process.env.AUFTRAG_TOKEN_SHA256 = require('node:crypto').createHash('sha256').update('ha').digest('hex');
  assert.strictEqual((await f.telegram('entwurf', { text })).status, 401, 'fremde Absenderadresse');
  process.env.AUFTRAG_VON = '127.0.0.1';
  assert.strictEqual((await f.telegram('entwurf', { text }, 'geheim')).status, 401);
  assert.strictEqual((await f.telegram('start', { id: 'x' }, 'geheim')).status, 401);
  assert.strictEqual((await f.post(AUFTRAG, 'ha')).status, 401, 'Schlüssel von HA gilt nur für Entwurf und Start');
  assert.strictEqual((await f.telegram('entwurf', { text: '' })).status, 400);
  assert.strictEqual((await f.telegram('start', { id: 'x' })).status, 410);

  // erfundene Nummer, Sondernummer, Rückfrage, kaputte Antwort → kein Entwurf
  for (const [nachricht, antwort, frage] of [[text, KI({ nummer: '076199999' }), /Welche Nummer/], ['Ruf 0900 123456 an', KI({ nummer: '0900123456' }), /Sondernummer/],
    ['Ruf die 110 an', KI({ nummer: '110' }), /Notruf/], [text, KI({ frage: 'Wann genau?' }), /Wann genau/]]) {
    f = await aufbau(t, { antworten: [antwort] });
    const r = await (await f.telegram('entwurf', { text: nachricht })).json();
    assert.strictEqual(r.ok, false);
    assert.match(r.frage, frage);
  }
  assert.strictEqual((await (await aufbau(t, { antworten: ['kein JSON'] })).telegram('entwurf', { text })).status, 502);

  for (const [o, ergebnis, zusammenfassung] of [
    [{ saetze: ['Ja, bis acht.'], antworten: [KI(), '🗣️ VOICE_RESPONSE: Danke.\n📴 AUFLEGEN', '{"zusammenfassung":"Offen bis acht."}'] }, 'notiz', /bis acht/],
    [{ antworten: [KI()], besetzt: true }, 'nicht_erreicht', /Besetzt/]]) {
    posts.length = 0;
    f = await aufbau(t, o);
    const e = await (await f.telegram('entwurf', { text })).json();
    assert.deepStrictEqual([e.ok, e.nummer, e.name, e.anliegen], [true, '+4976112345', 'Laden', 'Haben Sie morgen offen?']);
    assert.strictEqual(f.gewaehlt.length, 0, 'Entwurf wählt nicht');
    const [eins, zwei] = await Promise.all([f.telegram('start', { id: e.id }), f.telegram('start', { id: e.id })]);
    assert.deepStrictEqual([eins.status, zwei.status].sort(), [200, 410]);
    for (let i = 0; i < 300 && (offeneNotizen() || !posts.length); i++) await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(f.gewaehlt.length, 1);
    assert.deepStrictEqual([posts.length, posts[0].richtung, posts[0].ergebnis, posts[0].nummer, posts[0].name, posts[0].zustimmung], [1, 'aus', ergebnis, '+4976112345', 'Laden', null]);
    assert.match(posts[0].zusammenfassung, zusammenfassung);
  }

  f = await aufbau(t, { antworten: [KI()] });
  const alt = await (await f.telegram('entwurf', { text })).json();
  t.mock.method(Date, 'now', () => new Date().getTime() + 16 * 60000);
  assert.strictEqual((await f.telegram('start', { id: alt.id })).status, 410, 'nach 15 Minuten abgelaufen');
});

test('Telegram: Nummern aus dem Text', () => {
  const { nummernImText } = require('../lib/auftrag-entwurf');
  assert.deepStrictEqual(nummernImText('Ruf +49 761 12345 oder 0170/1234567 an, intern 601, um 19 Uhr für 2000 Euro am 02.01.2027'),
    ['+4976112345', '+491701234567', '601']);
});
