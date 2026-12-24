'use strict';
// Guru (944, Julian 23.12.) und Orakel (943, Julian 24.12.) lesen die Wissensdatenbank, die anderen Hotlines nicht.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '../..');

test('Guru, Messias und Orakel haben wissen (nur lesend), die anderen nicht', () => {
  const yaml = require('js-yaml');
  const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
  const book = yaml.load(compose.configs.telefonbuch.content).extensions;
  assert.match(book['944'].agent, /:3406$/);   // Guru nur über wissen-telefon (ohne Privates)
  assert.match(book['943'].agent, /:3408$/);   // eigener Dienst, stärkeres Modell
  assert.match(book['945'].agent, /:3406$/);   // Messias teilt sich den Dienst mit dem Guru
  for (const ext of ['942', '946', '947', '948']) assert.match(book[ext].agent, /:3404$/, ext);
  // Wer nachschlagen kann, braucht einen Dienst ohne Werkzeuge für Anrufer von außen
  for (const ext of ['943', '944', '945']) assert.match(book[ext].agent_extern, /:3404$/, ext);
  assert.ok(compose.services['agent-guru'].volumes.some(v => v.startsWith('./agents/guru:')));

  assert.ok(compose.services['agent-orakel'].volumes.some(v => v.startsWith('./agents/orakel:')));

  const guru = JSON.parse(fs.readFileSync(path.join(root, 'agents/guru/.claude/settings.json'), 'utf8')).permissions;
  assert.ok(guru.allow.includes('mcp__wissen__suchen'));
  assert.ok(!guru.allow.includes('mcp__wissen__offene_punkte'));
  assert.ok(guru.deny.includes('Bash'));
  assert.ok(fs.existsSync(path.join(root, 'agents/guru/.claude/mcp.json')));

  const hot = JSON.parse(fs.readFileSync(path.join(root, 'agents/hotlines/.claude/settings.json'), 'utf8')).permissions;
  assert.ok(!(hot.allow || []).some(a => /wissen/.test(a)));
  assert.ok(!fs.existsSync(path.join(root, 'agents/hotlines/.claude/mcp.json')), 'Hotlines dürfen kein MCP haben');
});

test('Nachschlagen nur intern: von außen, auch mit WG-PIN, geht an den Dienst ohne Werkzeuge', async () => {
  const h = require('../lib/extension-handlers');
  for (const p of [{ ext: '502' }, { ext: '500', person: '' }, { ext: '503', ort: 'St. Georgen' }, { ext: 'stg1', ort: 'St. Georgen' },
    { ext: '01701234567', extern: 'julian' }]) assert.strictEqual(h.nachschlagenErlaubt(p), true, JSON.stringify(p));
  for (const p of [null, {}, { ext: '01701234567' }, { ext: '01701234567', person: 'julian' }, { ext: '502', extern: 'wg' }, { extern: '1' },
    { extern: 'gast' }, { ext: '01701234567', extern: 'lars' }]) assert.strictEqual(h.nachschlagenErlaubt(p), false, JSON.stringify(p));

  // Der echte Weg: welcher Dienst wird gefragt?
  const axios = require('axios');
  const get = axios.get;
  axios.get = async () => ({ data: {} });
  try {
    const frage = async (pbxCaller) => {
      let r;
      await h.handleClaude({ callerId: pbxCaller.ext, pbxCaller, enableDtmf() {}, say: async () => {}, converse: async (url, o) => { r = { url, prompt: o.devicePrompt }; } },
        { extension: '943', type: 'claude', name: 'Orakel', prompt: 'ROLLE', agent: 'http://wissen', agent_extern: 'http://ohne' });
      return r;
    };
    const innen = await frage({ ext: '500' });
    assert.strictEqual(innen.url, 'http://wissen');
    assert.ok(innen.prompt.includes(h.MIT_NACHSCHLAGEN));
    const aussen = await frage({ ext: '01701234567', extern: 'wg' });
    assert.strictEqual(aussen.url, 'http://ohne');
    assert.ok(!aussen.prompt.includes(h.MIT_NACHSCHLAGEN));
    assert.match(aussen.prompt, /ROLLE[\s\S]*\[NACHSCHLAGEN\]/);
  } finally { axios.get = get; }
});
