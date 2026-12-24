'use strict';
// 23.12.: Wissensdatenbank im Code nach geprüftem Anrufer – nur Julian voll, alle anderen „wissen-telefon“.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '../..');

test('Fräulein: Julian → voller Dienst, alle anderen → wissen-telefon', () => {
  process.env.OWNER_CALLER_IDS = '502,601';
  const { operatorAgentUrl, identifyCaller } = require('../lib/extension-handlers');
  const dev = { extension: '700', agent: 'http://127.0.0.1:3401', agent_wg: 'http://127.0.0.1:3407' };
  assert.strictEqual(operatorAgentUrl(dev, identifyCaller('502', { ext: '502', person: 'julian' })), dev.agent);
  assert.strictEqual(operatorAgentUrl(dev, identifyCaller('613', { ext: '613', person: 'lars' })), dev.agent_wg);
  assert.strictEqual(operatorAgentUrl(dev, identifyCaller('500', { ext: '500', person: 'wohnzimmer' })), dev.agent_wg);
  // Behauptet „Julian“ im Namen, ist aber nicht seine Nebenstelle/Person
  assert.strictEqual(operatorAgentUrl(dev, identifyCaller('404', { ext: '404', name: 'Julian' })), dev.agent_wg);
});

test('Konfiguration: getrennte Dienste, Guru und Fräulein-WG nur mit wissen-telefon, ohne offene_punkte', () => {
  const yaml = require('js-yaml');
  const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
  const book = yaml.load(compose.configs.telefonbuch.content).extensions;
  assert.match(book['700'].agent_wg, /:3407$/);
  assert.match(book['944'].agent, /:3406$/);
  assert.match(book['943'].agent, /:3408$/);
  assert.match(book['945'].agent, /:3406$/);
  for (const ext of ['942', '946', '947', '948']) assert.match(book[ext].agent, /:3404$/, ext);
  assert.ok(compose.services['agent-vermittlung-wg'].volumes.some(v => v.startsWith('./agents/vermittlung-wg/.claude:/agent/.claude')));
  for (const d of ['agents/vermittlung-wg/.claude', 'agents/guru/.claude', 'agents/orakel/.claude', 'agents/homeassistant/.claude']) {
    const mcp = JSON.parse(fs.readFileSync(path.join(root, d, 'mcp.json'), 'utf8'));
    assert.match(mcp.mcpServers.wissen.url, /:8771\/mcp$/, d);
    const p = JSON.parse(fs.readFileSync(path.join(root, d, 'settings.json'), 'utf8')).permissions;
    assert.ok(!p.allow.includes('mcp__wissen__offene_punkte'), d);
    assert.ok(p.deny.includes('mcp__wissen__offene_punkte'), d);
    // 703 braucht Bash für bin/ha, sonst nichts
    if (/homeassistant/.test(d)) assert.ok(p.allow.every(a => /^Bash\([^ ]*bin\/ha:\*\)$|^mcp__wissen__(suchen|seite_lesen|liste_seiten)$/.test(a)), d);
    else assert.ok(p.deny.includes('Bash'), d);
  }
  assert.ok(!fs.existsSync(path.join(root, 'agents/hotlines/.claude/mcp.json')));
  assert.ok(!fs.existsSync(path.join(root, 'agents/gast/.claude/mcp.json')), 'Gast-Empfang ohne Wissens-Werkzeug');
});
