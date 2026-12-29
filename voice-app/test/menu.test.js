'use strict';
// Julian 22.12.: „Menü“ im Gespräch → per REFER ins Tastenmenü; 704 (Gast) nie ins interne Menü.
const test = require('node:test');
const assert = require('node:assert');
const { menuTarget, menuTransfer, withMenuHint } = require('../lib/extension-handlers');

test('Menü-Ziele je Nebenstelle', () => {
  delete process.env.MENU_TARGET_MAIN; delete process.env.MENU_TARGET_HA;
  process.env.MAIN_MENU_NUMBER = '0';
  assert.strictEqual(menuTarget({ extension: '700', type: 'operator' }), '0');
  assert.strictEqual(menuTarget({ extension: '701', type: 'host' }), '0');
  assert.strictEqual(menuTarget({ extension: '703', type: 'claude' }), '7');
  assert.strictEqual(menuTarget({ extension: '945', type: 'claude' }), '40');
  assert.strictEqual(menuTarget({ extension: '704', type: 'guest' }), null);
  assert.strictEqual(menuTarget({ extension: '703', menu_target: false }), null);
  process.env.MENU_TARGET_MAIN = '0*'; process.env.MENU_TARGET_HA = '7*';
  assert.strictEqual(menuTarget({ extension: '700' }), '0*');
  assert.strictEqual(menuTarget({ extension: '703' }), '7*');
  delete process.env.MENU_TARGET_MAIN; delete process.env.MENU_TARGET_HA;
});

test('Menü-Hinweis nur, wo es ein Ziel gibt', () => {
  assert.match(withMenuHint({ extension: '703' }, 'P'), /📋 MENÜ/);
  assert.strictEqual(withMenuHint({ extension: '704', type: 'guest' }, 'P'), 'P');
});

test('menuTransfer: REFER bei 📋 MENÜ, nichts beim Gast', async () => {
  const refers = [];
  const call = { transfer: async (t) => refers.push(t), say: async () => {} };
  assert.strictEqual(await menuTransfer(call, { extension: '703' }, 'Ich geb dir das Menü.\n📋 MENÜ'), true);
  assert.deepStrictEqual(refers, ['7']);
  assert.strictEqual(await menuTransfer(call, { extension: '704', type: 'guest' }, '📋 MENÜ'), false);
  assert.strictEqual(await menuTransfer(call, { extension: '703' }, 'Die Speisekarte heute …'), false);
  assert.deepStrictEqual(refers, ['7']);
});

test('Taste 0 im Gespräch → Menü (Plan 22.12.)', () => {
  const { inCallKeys } = require('../lib/extension-handlers');
  process.env.MAIN_MENU_NUMBER = '0';
  const call = (h) => ({ pbxCaller: h || {} });
  assert.strictEqual(inCallKeys({ extension: '703' }, call())['0'], '7');
  assert.strictEqual(inCallKeys({ extension: '701', type: 'host' }, call())['0'], '0');
  assert.strictEqual(inCallKeys({ extension: '944' }, call())['0'], '40');
  assert.strictEqual(inCallKeys({ extension: '704', type: 'guest' }, call())['0'], undefined);
  assert.strictEqual(inCallKeys({ extension: '700' }, call({ konferenz: '9' }))['0'], undefined);  // Rückweg Konferenz
  const k = inCallKeys({ extension: '703' }, call());
  assert.strictEqual(k['*'], '7'); assert.ok(k['#']);                                          // ✱/# unverändert
});

test('„Null“ nur allein', () => {
  const { isBareNull } = require('../lib/call-session');
  for (const t of ['Null', 'Null.', 'Null bitte', 'die Null', '0']) assert.strictEqual(isBareNull(t), true, t);
  for (const t of ['null Grad', 'null Bock', 'Licht auf null', 'in null Komma nix', 'Menü', '10']) assert.strictEqual(isBareNull(t), false, t);
});

test('Hauptmenü neu: Tasten beim Fräulein (PLAN-hauptmenue-neu.md)', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../lib/extension-handlers.js'), 'utf8');
  const map = src.match(/const OPERATOR_DTMF_MAP = (\{[^}]+\})/)[1];
  assert.doesNotMatch(map, /\b1:/);                // Taste 1 frei
  assert.match(map, /3: '30'/); assert.match(map, /9: '90'/);
  const { operatorSilenceText } = require('../lib/extension-handlers');
  assert.match(operatorSilenceText({}), /Einstellungen die Neun/);
  assert.doesNotMatch(operatorSilenceText({}), /Konferenzraum die 9/);
});

test('701 nur für Julian, solange RECHNER_NUR_JULIAN nicht aus ist (23.12.)', () => {
  const { rechnerErlaubt } = require('../lib/extension-handlers');
  assert.strictEqual(rechnerErlaubt({ callerId: '502', pbxCaller: { ext: '502', person: 'julian' } }), true);
  assert.strictEqual(rechnerErlaubt({ callerId: '500', pbxCaller: { ext: '500', person: 'wohnzimmer' } }), false);
  assert.strictEqual(rechnerErlaubt({ callerId: '613', pbxCaller: { ext: '613', person: 'lars' } }), false);
});

test('Claudia: Schalter RECHNER_NUR_JULIAN – an: nur Julian; aus: alle WG-Telefone, nie außen ohne seine PIN / St. Georgen', () => {
  const { rechnerErlaubtFuer, identifyCaller } = require('../lib/extension-handlers');
  const julian = identifyCaller('502', { ext: '502', person: 'julian' });
  const lars = identifyCaller('613', { ext: '613', person: 'lars' });
  const wohnz = identifyCaller('500', { ext: '500', person: 'wohnzimmer' });
  const aussenWg = identifyCaller('01701234567', { extern: 'wg' });
  const aussenLars = identifyCaller('01701234567', { extern: 'lars' });
  const aussenJulian = identifyCaller('01701234567', { extern: 'julian' });
  const stg = identifyCaller('stg1', { ext: 'stg1', ort: 'St. Georgen', person: 'ernst' });
  const fremd = identifyCaller('01701234567', null);

  process.env.RECHNER_NUR_JULIAN = 'true';
  assert.deepStrictEqual([julian, lars, wohnz, aussenJulian].map(rechnerErlaubtFuer), [true, false, false, true]);

  process.env.RECHNER_NUR_JULIAN = 'false';
  assert.deepStrictEqual([julian, lars, wohnz, aussenJulian].map(rechnerErlaubtFuer), [true, true, true, true]);
  assert.deepStrictEqual([aussenWg, aussenLars, stg, fremd].map(rechnerErlaubtFuer), [false, false, false, false]);
  delete process.env.RECHNER_NUR_JULIAN;
  assert.strictEqual(rechnerErlaubtFuer(lars), false, 'ohne Eintrag gilt: nur Julian');
});
