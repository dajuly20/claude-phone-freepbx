/**
 * Julian 15.12.: Stellt das Fräulein per Sprache durch, nennt sie die Durchwahl.
 * Run with: node --test test/durchwahl.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { withDurchwahl, weckerGesperrt } = require('../lib/extension-handlers');

test('fehlt die Nummer im Satz, wird die Durchwahl angehängt', () => {
  assert.strictEqual(withDurchwahl('🗣️ VOICE_RESPONSE: Ich stöpsle dich zu Silvan durch.\n🔀 TRANSFER: 23', 'Ich stöpsle dich zu Silvan durch.'),
    'Ich stöpsle dich zu Silvan durch. Die Durchwahl ist 2 3.');
});

test('steht die Nummer schon drin, bleibt der Satz', () => {
  const line = 'Ich verbinde dich mit 2 2, Julian.';
  assert.strictEqual(withDurchwahl('🔀 TRANSFER: 22', line), line);
});

test('Rechner: 0 1 3', () => {
  assert.strictEqual(withDurchwahl('💻 RECHNER', 'Ich gebe dich an deinen Rechner'), 'Ich gebe dich an deinen Rechner. Die Durchwahl ist 0 1 3.');
});

test('kein Anhang bei Notruf, Hauptmenü, Nummern nach außen und ohne Durchstellen', () => {
  for (const n of ['112', '110', '0', '01701234567']) {
    assert.strictEqual(withDurchwahl('🔀 TRANSFER: ' + n, 'Satz.'), 'Satz.');
  }
  assert.strictEqual(withDurchwahl('nur Antwort', 'Satz.'), 'Satz.');
});

test('Timer und Weckruf nur von Nebenstellen 4xx–6xx, andere Ziele frei', () => {
  for (const ziel of ['8310', '840730', '830', '840']) {
    assert.strictEqual(weckerGesperrt(ziel, { extension: '502' }), false);
    assert.strictEqual(weckerGesperrt(ziel, { extern: true }), true);
    assert.strictEqual(weckerGesperrt(ziel, { stg: true, extension: 'stg620' }), true);
    assert.strictEqual(weckerGesperrt(ziel, null), true);
  }
  assert.strictEqual(weckerGesperrt('80', { extern: true }), false);
});

test('Aufgelegt: Timer und Weckruf werden zum Rückruf, Löschen und andere Ziele nicht', () => {
  const { weckerAlsRueckruf } = require('../lib/call-session');
  const j = (ziel, von = '502') => {
    const m = weckerAlsRueckruf('Gut.\n🔀 TRANSFER: ' + ziel, von).match(/RÜCKRUF: (.*)/);
    return m && JSON.parse(m[1]);
  };
  assert.strictEqual(j('8310').in_minuten, 10);
  assert.strictEqual(j('83120').in_minuten, 120);
  assert.strictEqual(j('840730').um, '07:30');
  assert.strictEqual(j('84730').um, '07:30');
  assert.strictEqual(j('847').um, '07:00');
  for (const z of ['830', '840', '80', '24']) assert.strictEqual(j(z), null);
  assert.strictEqual(j('8310', '01701234567'), null);
});

test('Löschen: Hinweis nur, wenn an diesem Telefon noch ein eigener Rückruf offen ist', () => {
  const { offenerRueckruf } = require('../lib/extension-handlers');
  const { watches } = require('../lib/callback-watch');
  watches.set('t', { id: 't', to: '502', due: Date.parse('2026-12-29T06:30:00Z') });
  assert.match(offenerRueckruf('840', '502'), /um 0?7:30 Uhr/);
  assert.strictEqual(offenerRueckruf('840', '500'), '');
  assert.strictEqual(offenerRueckruf('840730', '502'), '');
  watches.clear();
  assert.strictEqual(offenerRueckruf('830', '502'), '');
});
