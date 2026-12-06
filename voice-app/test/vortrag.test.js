/**
 * Gänsehaut-Hotline (46): „Dunkel war's, der Mond schien helle“ wortgetreu vortragen.
 * Run with: node --test test/vortrag.test.js
 */
const test = require('node:test');
const assert = require('assert');
const path = require('path');

process.env.HOTLINES_DIR = path.join(__dirname, '..', '..', 'agents', 'hotlines');
delete require.cache[require.resolve('../lib/extension-config')];
const { loadHotline } = require('../lib/extension-config');
const { recite } = require('../lib/extension-handlers');

test('46: Vortrag geladen – 9 Strophen, Prompt nennt die Marke', () => {
  const h = loadHotline('46-gaensehaut');
  const v = h.vortraege['dunkel-wars'];
  assert.strictEqual(v.strophen.length, 9);
  assert.match(v.strophen[0], /^Dunkel war's, der Mond schien helle/);
  assert.match(v.strophen[8], /Morgenzeitung las\.$/);
  assert.match(h.prompt, /📜 VORTRAG: dunkel-wars/);
  assert.ok(h.vortrag_schluss);
});

test('recite: alle Strophen + Schluss, Verse mit „…“; ohne Marke nichts', async () => {
  const h = loadHotline('46-gaensehaut');
  const said = [];
  const call = { active: true, say: async (t) => { said.push(t); } };
  assert.strictEqual(await recite(call, h, 'Psst, hör zu.'), false);
  assert.strictEqual(await recite(call, h, 'Psst, hör gut zu.\n📜 VORTRAG: dunkel-wars'), true);
  assert.strictEqual(said.length, 10);
  assert.match(said[0], /helle, … schneebedeckt/);
  assert.match(said[8], /Morgenzeitung las\.$/);
  assert.strictEqual(said[9], h.vortrag_schluss);
});

test('recite: Anrufer legt auf → Vortrag bricht ab', async () => {
  const h = loadHotline('46-gaensehaut');
  const said = [];
  const call = { active: true, say: async (t) => { said.push(t); if (said.length === 2) call.active = false; } };
  await recite(call, h, '📜 VORTRAG: dunkel-wars');
  assert.strictEqual(said.length, 2);
});
