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
  assert.match(stg.greeting, /^Hallo Ernst oder Renate! Hier ist die Hausmeisterei\. Bei euch in St\. Georgen: Wohnzimmertisch/);
  assert.doesNotMatch(stg.greeting, /Allgemeinbereich|Rollos/);
  const jul = fuer('502', 'julian', 'Julian');
  assert.match(jul.greeting, /Julian! In deinem Zimmer: Licht, Rollos/);
  assert.match(jul.prompt, /gilt: Julians Zimmer/);
  assert.match(fuer('613', 'lars', 'Lars').prompt, /gilt: Zimmer von Lars/);
  assert.match(fuer('612', 'silvan', 'Silvan').greeting, /Licht oder Heizung\. Im Allgemeinbereich/);
  const kueche = fuer('500', '', 'Küche');
  assert.match(kueche.greeting, /Tach! Im Allgemeinbereich/);
  assert.match(kueche.prompt, /Raum des Telefons \(Küche\)/);
  // Wer sich nur „Julian“ nennt, bekommt nicht Julians Auswahl
  assert.match(auswahlFuer(dev, { name: 'Julian', owner: false }, false).greeting, /Im Allgemeinbereich: Licht in/);
  assert.match(auswahlFuer(dev, { name: 'Lars' }, true).greeting, /Sag Auswahl/);
  assert.strictEqual(auswahlFuer({}, {}, false), null);
});

test('Rechte: eigenes Zimmer nur von der eigenen Nebenstelle, keine Platzhalter mehr', () => {
  const p = JSON.parse(fs.readFileSync(path.join(root, 'agents/homeassistant/permissions.json'), 'utf8'));
  assert.doesNotMatch(JSON.stringify(p), /_NEBENSTELLE/);
  assert.deepStrictEqual([p.callers['light.lars_*'], p.callers['light.silvan_*'], p.callers['climate.climate_romina']], [['613'], ['612'], ['612']]);
  for (const k of Object.keys(p.callers)) assert.ok(p.write[k], k);
});
