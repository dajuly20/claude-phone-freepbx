/**
 * Gast-Empfang 704: Grenzen im Code.
 * Run with: node --test test/guest.test.js
 */
const test = require('node:test');
const assert = require('assert');
const guest = require('../lib/guest');

const allowed = guest.DEFAULT_TARGETS;

test('nur die feste Ziel-Liste: keine Handys, nichts nach außen, keine anderen Nummern', () => {
  for (const ok of ['22', '24', '211', '219', '249']) assert.strictEqual(guest.isAllowed(ok, allowed), true, ok);
  for (const no of ['228', '248', '0900123456', '+49170123', '110', '7', '703', '701', '0', '9', '61', '22 ', '2a'])
    assert.strictEqual(guest.isAllowed(no, allowed), no === '22 ', no); // '22 ' wird getrimmt → erlaubt
});

test('bekannter Anrufer nur mit Person oder echtem Namen', () => {
  assert.strictEqual(guest.isKnown(null), false);
  assert.strictEqual(guest.isKnown({ name: 'extern' }), false);
  assert.strictEqual(guest.isKnown({ name: 'Oma Erika' }), true);
  assert.strictEqual(guest.isKnown({ person: 'julian' }), true);
});

const pbx = { ziele: [
  { nummer: '22', name: 'Julian', beschreibung: 'zu Hause' },
  { nummer: '228', name: 'Julian Handy', beschreibung: 'direkt aufs Handy (+491701234567)' },
  { nummer: '703', name: 'Home Assistant' },
  { nummer: '229', name: 'Nachricht an Julian' }
] };

test('ohne Gast-Telefonbuch: nur erlaubte Namen, keine Beschreibungen/Handynummern', () => {
  const t = guest.buildGuestDirectory({ pbx, guestBook: null, allowed, known: true });
  assert.strictEqual(t, '- 22: Julian\n- 229: Nachricht an Julian');
});

test('Gast-Telefonbuch: Anwesenheit nur für bekannte Anrufer, Nummern darin werden entfernt', () => {
  const guestBook = { ziele: [{ nummer: '22', name: 'Julian', beschreibung: 'ist zu Hause' },
    { nummer: '24', name: 'Lars', beschreibung: 'unterwegs, Handy 0151 2345678' }] };
  const bekannt = guest.buildGuestDirectory({ pbx, guestBook, allowed, known: true });
  assert.match(bekannt, /- 22: Julian – ist zu Hause/);
  assert.doesNotMatch(bekannt, /2345678/);
  const fremd = guest.buildGuestDirectory({ pbx, guestBook, allowed, known: false });
  assert.doesNotMatch(fremd, /zu Hause|unterwegs/);
});

test('converse: callbacks:false hängt keinen Rückruf-Hinweis an, maxturns setzt endReason', async () => {
  const { CallSession } = require('../lib/call-session');
  const call = new CallSession({ endpoint: { on() {} }, dialog: { on() {} }, callUuid: 'g', options: {}, device: {} });
  const said = [];
  call.say = async (t) => { said.push(t); };
  call.listen = async () => 'Hallo';
  const prompts = [];
  call.askClaude = async (u, t, o) => { prompts.push(o.devicePrompt); return '🗣️ VOICE_RESPONSE: Wen möchtest du sprechen?\n⏰ RÜCKRUF: {"an":"0900","in_minuten":1}'; };
  await call.converse('x', { maxTurns: 2, callbacks: false, endText: null, maxSilentTurns: 0 });
  assert.strictEqual(call.endReason, 'maxturns');
  assert.ok(prompts.every(p => !/RÜCKRUF\]/.test(p)));
  assert.ok(!said.some(t => /Rückruf/.test(t)));
  assert.ok(!said.some(t => /eine Weile gesprochen/.test(t)));
});

test('X-PBX-Bekannt entscheidet, Anwesenheit wird lesbar', () => {
  assert.strictEqual(guest.isKnown({ bekannt: '0', name: 'Oma Erika' }), false);
  assert.strictEqual(guest.isKnown({ bekannt: '1' }), true);
  assert.strictEqual(guest.presenceText('julian=home;lars=not_home'), '- Julian: zu Hause\n- Lars: nicht zu Hause');
  assert.strictEqual(guest.presenceText('x=home; <script>=home'), '- X: zu Hause');
  assert.strictEqual(guest.presenceText(''), '');
});
