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
