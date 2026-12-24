'use strict';
// Guru (944, Julian 23.12.) und Orakel (943, Julian 24.12.) lesen die Wissensdatenbank, die anderen Hotlines nicht.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '../..');

test('Guru und Orakel haben wissen (nur lesend), die anderen nicht', () => {
  const yaml = require('js-yaml');
  const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
  const book = yaml.load(compose.configs.telefonbuch.content).extensions;
  assert.match(book['944'].agent, /:3406$/);   // Guru nur über wissen-telefon (ohne Privates)
  assert.match(book['943'].agent, /:3408$/);   // eigener Dienst, stärkeres Modell
  for (const ext of ['942', '945', '946', '947', '948']) assert.match(book[ext].agent, /:3404$/, ext);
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
