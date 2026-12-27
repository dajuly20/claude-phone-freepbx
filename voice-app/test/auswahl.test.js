'use strict';
// Julian 24.12.: 703 sagt je Anrufer die passende Auswahl an und hört dann zu.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');
const root = path.join(__dirname, '../..');
const { auswahlFuer, identifyCaller } = require('../lib/extension-handlers');
const compose = yaml.load(fs.readFileSync(path.join(root, 'docker-compose.yml'), 'utf8'));
const dev = yaml.load(compose.configs.telefonbuch.content).extensions['703'];

test('Auswahl je Anrufer: St. Georgen, Julian, Lars, Silvan, alle anderen', () => {
  const fuer = (ext, person, name, ort) => auswahlFuer(dev, identifyCaller(ext, { ext, person, name, ort }), false);
  const stg = fuer('503', '', 'Ernst oder Renate', 'St. Georgen, bei Ernst und Renate');
  assert.match(stg.greeting, /^Hallo Ernst oder Renate! Hier ist die Hausmeisterei\. Wat brauchste\?/);
  assert.match(stg.text, /^Bei euch in St\. Georgen: Wohnzimmertisch/);
  assert.doesNotMatch(stg.text, /Allgemeinbereich|Rollos/);
  const jul = fuer('502', 'julian', 'Julian');
  assert.match(jul.greeting, /Julian! Wat brauchste\? .*wart kurz/);   // Auswahl erst nach Schweigen
  assert.match(jul.text, /^In deinem Zimmer: Licht, Rollos/);
  assert.match(jul.prompt, /gilt: Julians Zimmer/);
  assert.match(fuer('613', 'lars', 'Lars').prompt, /gilt: Zimmer von Lars/);
  assert.match(fuer('612', 'silvan', 'Silvan').text, /Licht oder Heizung\. Im Allgemeinbereich/);
  assert.match(jul.prompt, /„Mein Zimmer“ und „bei mir“ heißt hier: Julians Zimmer/);
  // „Mein Zimmer“ nur an eigenen Nebenstellen oder mit PIN; in Küche/Wohnzimmer angemeldet (91) → nachfragen
  for (const ext of ['401', '601', '611']) assert.match(fuer(ext, 'julian', 'Julian').prompt, /heißt hier: Julians Zimmer/, ext);
  assert.match(auswahlFuer(dev, identifyCaller('0170', { extern: 'julian' }), false).prompt, /heißt hier: Julians Zimmer/);
  for (const [ext, p, n] of [['501', 'julian', 'Julian'], ['500', 'lars', 'Lars'], ['403', '', 'Wohnzimmer'], ['503', '', 'Ernst oder Renate']]) {
    const a = fuer(ext, p, n, ext === '503' ? 'St. Georgen' : '');
    assert.match(a.prompt, /unklar: erst fragen/, ext);
    assert.doesNotMatch(a.prompt, /Julians Zimmer|Zimmer von Lars/, ext);
  }
  const kueche = fuer('500', '', 'Küche');
  assert.match(kueche.text, /^Im Allgemeinbereich/);
  assert.match(kueche.prompt, /Raum des Telefons \(Küche\)/);
  // Wer sich nur „Julian“ nennt, bekommt nicht Julians Auswahl
  assert.match(auswahlFuer(dev, { name: 'Julian', owner: false }, false).text, /Im Allgemeinbereich: Licht in/);
  assert.match(auswahlFuer(dev, { name: 'Lars' }, true).greeting, /Sag Auswahl/);
  assert.strictEqual(auswahlFuer({}, {}, false), null);
});

test('Rechte: eigenes Zimmer nur von der eigenen Nebenstelle, keine Platzhalter mehr', () => {
  const p = JSON.parse(fs.readFileSync(path.join(root, 'agents/homeassistant/permissions.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(p), /_NEBENSTELLE/);
  assert.deepStrictEqual([p.callers['light.lars_*'], p.callers['light.silvan_*'], p.callers['climate.climate_romina']], [['613'], ['612'], ['612']]);
  // Liste von Julians Nebenstellen steht zweimal (bin/ha läuft im anderen Container)
  const ha = fs.readFileSync(path.join(root, 'agents/homeassistant/bin/ha'), 'utf8');
  assert.ok(ha.includes('/^(' + dev.auswahl.julian.nebenstellen.join('|') + ')$/'));
  for (const k of Object.keys(p.callers)) assert.ok(p.write[k], k);
});
