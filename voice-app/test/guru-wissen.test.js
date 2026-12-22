'use strict';
// Julian 23.12.: Nur der Guru (944) liest die Wissensdatenbank – die anderen Hotlines (z. B. Orakel) nicht.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '../..');

test('Guru hat wissen (nur lesend), Orakel & Co. nicht', () => {
  const yaml = require('js-yaml');
  const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
  const book = yaml.load(compose.configs.telefonbuch.content).extensions;
  // 944 vorerst wieder ohne Wissensdatenbank (Leck im Test 23.12.), Dienst agent-guru bleibt vorbereitet
  for (const ext of ['942', '943', '944', '945', '946', '947', '948']) assert.match(book[ext].agent, /:3404$/, ext);
  assert.ok(compose.services['agent-guru'].volumes.some(v => v.startsWith('./agents/guru:')));

  const guru = JSON.parse(fs.readFileSync(path.join(root, 'agents/guru/.claude/settings.json'), 'utf8')).permissions;
  assert.ok(guru.allow.includes('mcp__wissen__suchen'));
  assert.ok(guru.deny.includes('mcp__wissen__vorschlag_einreichen'));
  assert.ok(guru.deny.includes('Bash'));
  assert.ok(fs.existsSync(path.join(root, 'agents/guru/.claude/mcp.json')));

  const hot = JSON.parse(fs.readFileSync(path.join(root, 'agents/hotlines/.claude/settings.json'), 'utf8')).permissions;
  assert.ok(!(hot.allow || []).some(a => /wissen/.test(a)));
  assert.ok(!fs.existsSync(path.join(root, 'agents/hotlines/.claude/mcp.json')), 'Hotlines dürfen kein MCP haben');
});
