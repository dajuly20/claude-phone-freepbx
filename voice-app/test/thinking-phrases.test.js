'use strict';
// Julian 22.12.: Der Messias (945) sagt beim Nachdenken eigene Sprüche statt „Zugriff auf den Mainframe…“.
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');

test('Orakel und Guru: eigene Denk-Sprüche', () => {
  for (const d of ['43-orakel', '44-guru']) {
    const a = JSON.parse(fs.readFileSync(path.join(__dirname, '../../agents/hotlines', d, 'agent.json'), 'utf8'));
    assert.ok(a.denksprueche.length >= 5, d);
  }
});

test('Messias: Denk-Sprüche aus agent.json', () => {
  const a = JSON.parse(fs.readFileSync(path.join(__dirname, '../../agents/hotlines/45-messias/agent.json'), 'utf8'));
  assert.ok(a.denksprueche.includes('Ich kehre in mich.'));
  assert.ok(a.denksprueche.includes('Darüber muss ich kurz meditieren.'));
  assert.ok(!a.denksprueche.some(p => /Mainframe/i.test(p)));
});

test('conversation-loop nimmt je Agent eigene Sprüche, sonst die Standardliste', () => {
  const { getRandomThinkingPhrase } = require('../lib/conversation-loop');
  assert.strictEqual(getRandomThinkingPhrase(['Ich kehre in mich.']), 'Ich kehre in mich.');
  assert.ok(getRandomThinkingPhrase().length > 0);
});

test('Jede Figur hat eigene Denk-Sprüche und Zwischenansagen (23.12.)', () => {
  const yaml = require('js-yaml');
  const compose = yaml.load(fs.readFileSync(path.join(__dirname, '../../docker-compose.yml'), 'utf8'));
  const book = yaml.load(compose.configs.telefonbuch.content).extensions;
  for (const ext of ['700', '701', '703', '704']) {
    assert.ok((book[ext].thinking_phrases || []).length >= 2, ext + ' Denk-Sprüche');
    assert.ok((book[ext].wait_texts || []).length >= 2, ext + ' Zwischenansagen');
  }
  process.env.HOTLINES_DIR = path.join(__dirname, '../../agents/hotlines');
  const { loadHotline } = require('../lib/extension-config');
  for (const d of fs.readdirSync(process.env.HOTLINES_DIR).filter(d => /^\d\d-/.test(d))) {
    const h = loadHotline(d);
    assert.ok((h.thinking_phrases || []).length >= 2, d + ' Denk-Sprüche');
    assert.ok((h.wait_texts || []).length >= 2, d + ' Zwischenansagen');
  }
});

test('Allgemeine Liste ohne Mainframe & Co., nie zweimal derselbe Spruch', () => {
  const { THINKING_PHRASES, getRandomThinkingPhrase, pickNoRepeat } = require('../lib/call-session');
  assert.ok(!THINKING_PHRASES.some(p => /Mainframe|Neuronale|Orakel/.test(p)));
  let last = null;
  for (let i = 0; i < 200; i++) { const p = getRandomThinkingPhrase(['a', 'b', 'c'], last); assert.notStrictEqual(p, last); last = p; }
  assert.strictEqual(pickNoRepeat(['nur'], 'nur'), 'nur');
});
