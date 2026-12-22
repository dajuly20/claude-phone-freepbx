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
