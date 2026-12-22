/**
 * Konferenz-Einladung durch die Vermittlung.
 * Run with: node --test test/conference-invite.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { inviteToConference, parseKonferenz } = require('../lib/conference-invite');

test('parseKonferenz: Ziele, ohne Doppelte und Notruf, max 5', () => {
  assert.deepStrictEqual(parseKonferenz('Ich hole sie dazu.\n👥 KONFERENZ: 24, 23;24 112'), ['24', '23']);
  assert.deepStrictEqual(parseKonferenz('👥 KONFERENZ: 1 2 3 4 5 6 7'), ['1', '2', '3', '4', '5']);
  assert.strictEqual(parseKonferenz('🔀 TRANSFER: 24'), null);
});

// Fake-Gespräch: sagt, hört zu, Tasten, REFER
function fakeSession(script) {
  return class {
    constructor({ callerId }) { this.target = callerId; this.active = true; this.said = []; this.referred = null; script.sessions.push(this); }
    async say(t) { this.said.push(t); }
    enableDtmf(h) { const d = script.dtmf[this.target]; if (d) setTimeout(() => h(d), 5); }
    async listen() { const t = script.speech[this.target]; return t === undefined ? new Promise(() => {}) : t; }
    async transfer(room) { this.referred = room; }
    async close() { this.closed = true; }
  };
}

test('inviteToConference: Taste 1 / „ja“ → REFER auf 9, „nein“ abgelehnt, besetzt nicht erreicht', async () => {
  const dialed = [];
  const script = { sessions: [], dtmf: { 24: '1' }, speech: { 23: 'Ja klar', 25: 'nein danke' } };
  const deps = {
    CallSession: fakeSession(script),
    initiateOutboundCall: async (srf, ms, o) => {
      dialed.push(o.to);
      if (o.to === '260') throw new Error('busy');
      return { dialog: {}, endpoint: { uuid: 'u-' + o.to } };
    }
  };
  const r = await inviteToConference(['24', '23', '25', '26'],
    { srf: {}, mediaServer: {}, options: {}, device: { extension: '700' }, inviter: 'Julian', deps });
  assert.deepStrictEqual(r, { 24: 'dabei', 23: 'dabei', 25: 'abgelehnt', 26: 'nicht erreicht' });
  const lars = script.sessions.find(s => s.target === '24');
  assert.strictEqual(lars.referred, '29');   // Konferenzraum seit Hauptmenü neu
  assert.match(lars.said[0], /Julian holt dich in den Konferenzraum/);
  assert.ok(script.sessions.every(s => s.closed));
  assert.deepStrictEqual(dialed.sort(), ['230', '240', '250', '260']);  // Direktnummern 2x0
});

test('inviteToConference ohne srf → Fehler', async () => {
  await assert.rejects(inviteToConference(['24'], {}), /srf\/mediaServer/);
});

test('konferenzNamen: Namen aus dem Telefonbuch, sonst Nummer', () => {
  const { konferenzNamen } = require('../lib/extension-handlers');
  const pbx = { ziele: [{ nummer: '24', name: 'Lars' }, { nummer: '23', name: 'Silvan' }] };
  assert.strictEqual(konferenzNamen(['24'], pbx), 'Lars');
  assert.strictEqual(konferenzNamen(['24', '23'], pbx), 'Lars und Silvan');
  assert.match(konferenzNamen(['24', '23', '77'], pbx), /^Lars, Silvan und die /);
});

test('directNumber: Personen 2x → 2x0, sonst unverändert', () => {
  const { directNumber } = require('../lib/conference-invite');
  assert.strictEqual(directNumber('22'), '220');
  assert.strictEqual(directNumber('27'), '270');
  assert.strictEqual(directNumber('21'), '21');
  assert.strictEqual(directNumber('224'), '224');
  assert.strictEqual(directNumber('0170123'), '0170123');
});
