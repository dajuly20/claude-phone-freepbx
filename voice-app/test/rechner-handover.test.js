/**
 * Julian 14.12.: Fräulein → Rechner – hörbar der Rechner (eigene Stimme, kurze Begrüßung),
 * kein Vermittlungssatz als erste Anfrage, Hinweis „du bist das Ziel“ im Prompt.
 * Run with: node --test test/rechner-handover.test.js
 */
const test = require('node:test');
const assert = require('assert');
const { handOverToRechner, RECHNER_HANDOVER_HINT } = require('../lib/extension-handlers');

test('Übergabe an den Rechner: Stimme/Gerät wechseln, eigene Begrüßung, keine Vorab-Anfrage', async () => {
  const calls = [];
  const call = {
    active: true, voiceId: 'FRAEULEIN', device: { extension: '700', type: 'operator' },
    askClaude: async (...a) => { calls.push(['ask', ...a]); return ''; },
    converse: async (url, opts) => { calls.push(['converse', url, opts]); }
  };
  const rechner = { apiUrl: 'http://pc:3333', device: { extension: '701', type: 'host', voiceId: 'OMA', prompt: 'P701' } };
  await handOverToRechner(call, rechner, { line: 'Anrufer: Julian' });
  assert.strictEqual(call.voiceId, 'OMA');
  assert.strictEqual(call.device.extension, '701');
  assert.strictEqual(calls.length, 1);
  const [kind, url, opts] = calls[0];
  assert.strictEqual(kind, 'converse');
  assert.strictEqual(url, 'http://pc:3333');
  assert.match(opts.greeting, /Rechner/);
  assert.ok(!/verbind/i.test(opts.greeting));
  assert.ok(opts.devicePrompt.includes(RECHNER_HANDOVER_HINT));
  assert.ok(opts.devicePrompt.startsWith('P701'));
});

test('Übergabe nutzt die Begrüßung des Rechners (Claudia), wenn gesetzt', async () => {
  const calls = [];
  const call = { active: true, voiceId: 'FRAEULEIN', device: { extension: '700', type: 'operator' },
    converse: async (url, opts) => { calls.push(opts); } };
  const greeting = 'Hallo, hier ist Claudia. Höhö! Ik bin die Trulla, die der janzen Scheiße hier noch schönen Klang verleiht!';
  const rechner = { apiUrl: 'http://pc:3333', device: { extension: '701', type: 'host', voiceId: 'OMA', greeting } };
  await handOverToRechner(call, rechner, null);
  assert.strictEqual(calls[0].greeting, greeting);
});
