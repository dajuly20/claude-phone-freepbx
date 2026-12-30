/**
 * PBX caller headers, greeting, REFER outcome.
 * Run with: node --test test/pbx-caller.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { EventEmitter } = require('events');
const { extractPbxCaller } = require('../lib/sip-handler');
const { identifyCaller, operatorGreeting, spokenDigits } = require('../lib/extension-handlers');
const { waitForReferOutcome } = require('../lib/call-session');

const req = (h) => ({ get: (k) => h[k] });

test('X-PBX-Caller headers are decoded, Sprechpause erkannt', () => {
  const c = extractPbxCaller(req({ 'X-PBX-Caller-Ext': '502', 'X-PBX-Caller-Person': 'julian',
    'X-PBX-Caller-Name': 'Julian', 'X-PBX-Caller-Geraet': 'Snom',
    'X-PBX-Caller-Ort': 'Julians%20Zimmer%2C%20Schreibtisch%20links' }));
  assert.deepStrictEqual(c, { ext: '502', person: 'julian', name: 'Julian', geraet: 'Snom',
    ort: 'Julians Zimmer, Schreibtisch links', sprachtext: '', extern: '', konferenz: '', zurueck: '', ungueltig: '', bekannt: '', firma: false, anwesenheit: '', anrufId: '', nichtErreicht: '', begruesst: false, ton: false, sprechpause: false });
  assert.strictEqual(extractPbxCaller(req({})), null);
  assert.strictEqual(extractPbxCaller(req({ 'X-PBX-Caller-Ext': '502', 'X-PBX-Sprechpause': '1' })).sprechpause, true);
  assert.strictEqual(extractPbxCaller(req({ 'X-PBX-Caller-Ext': '502', 'X-PBX-Via': 'sprechpause' })).sprechpause, true);
  const st = extractPbxCaller(req({ 'X-PBX-Caller-Ext': '502', 'X-PBX-Sprachtext': 'Mach%20das%20Licht%20im%20Flur%20an' }));
  assert.strictEqual(st.sprachtext, 'Mach das Licht im Flur an');
  assert.strictEqual(st.sprechpause, true);
});

test('greeting: nur wer anruft; ohne Person Raum, sonst Nebenstelle, und Hinweis auf 91; Sprechpause kurz', () => {
  const julian = identifyCaller('502', { ext: '502', person: 'julian', name: 'Julian', geraet: 'Snom',
    ort: 'Julians Zimmer, Schreibtisch links' });
  assert.strictEqual(julian.owner, true);
  assert.match(julian.line, /Nebenstelle 502 – Julian, Gerät: Snom, Ort: Julians Zimmer/);
  const g = operatorGreeting(julian);
  assert.match(g, /^Fernamt\. Hallo Julian\. (Wen soll|Raus damit)/);
  assert.doesNotMatch(g, /Snom|Schreibtisch/);

  const wz = identifyCaller('500', { ext: '500', person: '', name: 'Wohnzimmer', geraet: 'Snom', ort: '' });
  assert.strictEqual(wz.owner, false);
  assert.strictEqual(wz.room, 'Wohnzimmer');
  assert.strictEqual(operatorGreeting(wz), 'Fernamt. Hallo, Wohnzimmer. Deinen Namen trägt die 9 1 ein. Wen soll ich stöpseln?');

  const unk = identifyCaller('403', { ext: '403', person: '', name: 'Nebenstelle 403', geraet: '', ort: '' });
  assert.strictEqual(unk.room, '');
  assert.match(operatorGreeting(unk), /Nebenstelle 4 0 3, wen soll ich stöpseln\? Deinen Namen/);

  const sp = identifyCaller('502', { ext: '502', person: 'julian', name: 'Julian', sprechpause: true });
  assert.strictEqual(operatorGreeting(sp), 'Ja? Was kann ich für dich tun?');
  assert.strictEqual(spokenDigits('*1'), 'Stern 1');
});

test('Hotline-Bögen laden: Begrüßung, Stimme, Prompt mit Rückweg 40', () => {
  process.env.HOTLINES_DIR = require('path').join(__dirname, '..', '..', 'agents', 'hotlines');
  delete require.cache[require.resolve('../lib/extension-config')];
  const { loadHotline } = require('../lib/extension-config');
  for (const d of ['42-it-abteilung', '43-orakel', '44-guru', '45-messias', '46-gaensehaut',
    '47-kuenstliche-liebe', '48-k-hole']) {
    const h = loadHotline(d);
    assert.ok(h.greeting && h.voice && h.name, d);
    assert.match(h.prompt, /TRANSFER: 40/);
    assert.match(h.prompt, /AUFLEGEN/);
    assert.deepStrictEqual(h.transfer_targets, ['40']);
  }
});

test('REFER outcome: 404 sipfrag fails, dialog end succeeds, timeout null', async () => {
  const mk = () => Object.assign(new EventEmitter(), {});
  let d = mk();
  let o = waitForReferOutcome(d, 1000);
  let answered = 0;
  d.emit('notify', { body: 'SIP/2.0 100 Trying' }, { send: () => answered++ });
  d.emit('notify', { body: 'SIP/2.0 404 Not Found\r\n' }, { send: () => answered++ });
  assert.deepStrictEqual(await o.promise, { code: 404, reason: 'Not Found' });
  assert.strictEqual(answered, 2);
  assert.strictEqual(d.listenerCount('notify'), 0);

  d = mk(); o = waitForReferOutcome(d, 1000); d.emit('destroy');
  assert.strictEqual((await o.promise).code, 200);

  d = mk(); o = waitForReferOutcome(d, 20);
  assert.strictEqual(await o.promise, null);
});

test('converse: firstTranscript wird ohne Zuhören als erste Äußerung genommen', async () => {
  const { CallSession } = require('../lib/call-session');
  const said = [];
  const asked = [];
  let listened = 0;
  const fake = Object.create(CallSession.prototype);
  Object.assign(fake, {
    active: true, handedOff: false, callerId: '502', device: { extension: '703' },
    say: async (t) => { said.push(t); },
    listen: async () => { listened++; fake.active = false; return ''; },
    askClaude: async (api, t) => { asked.push(t); return '🗣️ VOICE_RESPONSE: Licht ist an.'; }
  });
  await fake.converse('http://x', { greeting: null, firstTranscript: 'Mach das Licht im Flur an',
    firstSilenceMs: 5000, onFirstSilence: async () => said.push('HINT') });
  assert.deepStrictEqual(asked, ['Mach das Licht im Flur an']);
  assert.ok(!said.includes('HINT'));
  assert.strictEqual(said[0], 'Licht ist an.');
  assert.strictEqual(listened, 1);
});

test('X-PBX-Extern: PIN caller counts like the person, wg without name', () => {
  const j = extractPbxCaller(req({ 'X-PBX-Extern': 'julian', 'X-PBX-Caller-Name': 'extern' }));
  assert.strictEqual(j.extern, 'julian');
  const julian = identifyCaller('+4917012345', j);
  assert.strictEqual(julian.owner, true);
  assert.strictEqual(julian.name, 'Julian');
  assert.match(julian.line, /von außen, Nummer \+4917012345, per PIN .* als Julian\. Darf alles/);
  assert.match(operatorGreeting(julian), /Hallo Julian\./);

  const wg = identifyCaller('+4976112345', extractPbxCaller(req({ 'X-PBX-Extern': 'wg' })));
  assert.strictEqual(wg.owner, false);
  assert.strictEqual(wg.name, '');
  assert.match(wg.line, /WG-Mitglied/);
  assert.match(operatorGreeting(wg), /Hallo da draußen\./);
});

test('Raute/Stern: 700–703 bekommen # → 0# (Bug) und ✱ → 1 (703: 7), Hotlines nicht', () => {
  const { starHashMap, matchKeyword, OPERATOR_KEYWORDS } = require('../lib/extension-handlers');
  assert.deepStrictEqual(starHashMap({ extension: '700' }), { '#': '0#', '*': '0' });
  assert.deepStrictEqual(starHashMap({ extension: '703' }), { '#': '0#', '*': '7' });
  assert.deepStrictEqual(starHashMap({ extension: '944' }), {});
  assert.deepStrictEqual(starHashMap({ extension: '700', star_hash: false }), {});
  assert.deepStrictEqual(starHashMap({ extension: '944', star_hash: true, star_target: '40' }), { '#': '0#', '*': '40' });
  assert.strictEqual(matchKeyword('Zur Einkaufsliste bitte', OPERATOR_KEYWORDS), '80');
  for (const t of ['Bugliste', 'To-do-Liste', 'Wunschliste']) assert.strictEqual(matchKeyword(t, OPERATOR_KEYWORDS), null, t);
});

test('transfer: # wird in der SIP-Adresse als %23 verschickt, ✱ bleibt', async () => {
  const { CallSession } = require('../lib/call-session');
  const ziele = [];
  const fake = Object.assign(Object.create(CallSession.prototype), {
    active: false, callUuid: 'x', device: { extension: '700', sipDomain: 'pbx' },
    dialog: Object.assign(new (require('events'))(), { request: async (o) => { ziele.push(o.headers['Refer-To']); return { status: 500 }; } })
  });
  for (const t of ['0#', '0*', '22']) await assert.rejects(fake.transfer(t), /REFER rejected/);
  assert.deepStrictEqual(ziele, ['<sip:0%23@pbx>', '<sip:0*@pbx>', '<sip:22@pbx>']);
});

test('MAIN_MENU_NUMBER=0: ✱ führt auf 0 (703 weiter auf 7)', () => {
  const { starHashMap } = require('../lib/extension-handlers');
  process.env.MAIN_MENU_NUMBER = '0';
  try {
    assert.strictEqual(starHashMap({ extension: '700' })['*'], '0');
    assert.strictEqual(starHashMap({ extension: '703' })['*'], '7');
  } finally { delete process.env.MAIN_MENU_NUMBER; }
  assert.strictEqual(starHashMap({ extension: '700' })['*'], '0');
});

test('✱ führt dorthin zurück, wo man herkam', () => {
  const { starHashMap } = require('../lib/extension-handlers');
  const call = (h) => ({ pbxCaller: extractPbxCaller(req(h)) });
  assert.strictEqual(starHashMap({ extension: '700' }, call({ 'X-PBX-Zurueck': '9' }))['*'], '9');
  assert.strictEqual(starHashMap({ extension: '703' }, call({ 'X-PBX-Zurueck': '1' }))['*'], '1');
  assert.strictEqual(starHashMap({ extension: '703' }, call({ 'X-PBX-Caller-Ext': '502' }))['*'], '7');
  assert.strictEqual(starHashMap({ extension: '700' }, call({ 'X-PBX-Konferenz': '9', 'X-PBX-Zurueck': '9' }))['*'], 'AUFLEGEN');
  assert.strictEqual(starHashMap({ extension: '700' }, call({ 'X-PBX-Zurueck': 'drop table' }))['*'], '0');
  assert.strictEqual(starHashMap({ extension: '700' }, { pbxCaller: null })['*'], '0');
});

test('X-PBX-Ungueltig wird gelesen', () => {
  assert.strictEqual(extractPbxCaller(req({ 'X-PBX-Ungueltig': '245', 'X-PBX-Caller-Ext': '502' })).ungueltig, '245');
});

test('Begrüßung: innerhalb 1 Stunde kurz, danach wieder voll', () => {
  const { calledRecently, operatorGreeting } = require('../lib/extension-handlers');
  const c = { extension: '4711', name: 'Julian' };
  const t0 = 1e12;
  assert.strictEqual(calledRecently(c, '4711', t0), false);
  assert.strictEqual(calledRecently(c, '4711', t0 + 30 * 60000), true);
  assert.strictEqual(calledRecently(c, '4711', t0 + 30 * 60000 + 3600001), false);
  assert.strictEqual(operatorGreeting(c, { short: true }), 'Fernamt. Wen soll ich stöpseln?');
  assert.match(operatorGreeting(c, { short: false }), /Hallo Julian/);
  assert.strictEqual(operatorGreeting({ sprechpause: true }, { short: true }), 'Ja? Was kann ich für dich tun?');
});

test('St. Georgen (fritz-stg): „Ach, Ernst …“, wie intern, ohne Nebenstellen-Ansage', () => {
  const ernst = identifyCaller('stg613', extractPbxCaller(req({ 'X-PBX-Caller-Ext': 'stg613',
    'X-PBX-Caller-Person': 'ernst', 'X-PBX-Caller-Ort': 'St.%20Georgen' })));
  assert.strictEqual(ernst.stg, true);
  assert.strictEqual(ernst.owner, false);
  assert.strictEqual(ernst.name, 'Ernst');
  assert.match(ernst.line, /aus St\. Georgen.*nicht zurückrufbar.*260/);
  assert.match(operatorGreeting(ernst), /^Fernamt\. Ach, Ernst! Schön, dass du aus St\. Georgen anrufst/);
  assert.strictEqual(operatorGreeting(ernst, { short: true }), 'Ach, Ernst! Wen soll ich stöpseln?');
  const renate = identifyCaller('stg612', { ext: 'stg612', person: 'renate', name: 'Renate', ort: 'St. Georgen' });
  assert.match(operatorGreeting(renate), /Ach, Renate!/);
  const anon = identifyCaller('stg611', { ext: 'stg611', person: '', name: 'St. Georgen', ort: 'St. Georgen' });
  assert.strictEqual(anon.name, '');
  const g = operatorGreeting(anon);
  assert.match(g, /Ach, St\. Georgen!/);
  assert.doesNotMatch(g, /Nebenstelle|0 1 2/);
});

test('Snom 503 (St. Georgen): „Hallo Ernst oder Renate!“, zurückrufbar, Bereich eltern, kein 701', () => {
  const { rechnerErlaubtFuer } = require('../lib/extension-handlers');
  const c = identifyCaller('503', { ext: '503', person: '', name: 'Ernst oder Renate', geraet: 'Snom 821',
    ort: 'St. Georgen, bei Ernst und Renate' });
  assert.strictEqual(c.stg, true);
  assert.strictEqual(c.owner, false);
  assert.strictEqual(operatorGreeting(c), 'Fernamt. Hallo Ernst oder Renate! Wen soll ich stöpseln?');
  assert.strictEqual(operatorGreeting(c, { short: true }), 'Hallo Ernst oder Renate! Wen soll ich stöpseln?');
  assert.match(c.line, /„eltern“\), nicht die WG/);
  assert.doesNotMatch(c.line, /nicht zurückrufbar/);
  process.env.RECHNER_NUR_JULIAN = 'false';
  assert.strictEqual(rechnerErlaubtFuer(c), false);
  delete process.env.RECHNER_NUR_JULIAN;
});
