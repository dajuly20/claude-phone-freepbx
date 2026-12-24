'use strict';
// 24.12.: Von der 503 (St. Georgen) meint ein Auftrag ohne Ortsangabe nie die WG – im Code von bin/ha, nicht nur im Prompt.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const path = require('path');
const { execFile } = require('child_process');
const HA = path.join(__dirname, '../../agents/homeassistant/bin/ha');

test('bin/ha: 503 schaltet die WG nur mit --wg, assist bekommt den Ort', async () => {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let b = '';
    req.on('data', d => { b += d; }).on('end', () => { seen.push({ url: req.url, body: JSON.parse(b) }); res.end('{}'); });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const ha = (caller, ...args) => new Promise(r => execFile(process.execPath, [HA, ...args], { env: { ...process.env,
    HA_URL: 'http://127.0.0.1:' + srv.address().port, HA_TOKEN: 'x', CLAUDE_PHONE_CALLER: caller } }, err => r(err ? err.code : 0)));
  const aus = ['call', 'light.turn_off', 'light.lampewohnzimmer'];
  try {
    assert.strictEqual(await ha('503', ...aus), 1);
    assert.strictEqual(seen.length, 0);
    assert.strictEqual(await ha('503', ...aus, '--wg'), 0);
    assert.strictEqual(await ha('500', ...aus), 0);
    await ha('503', 'assist', 'Licht im Wohnzimmer aus');
    await ha('503', 'assist', 'Licht im Wohnzimmer aus', '--wg');
    await ha('500', 'assist', 'Licht im Wohnzimmer aus');
    const texte = seen.slice(2).map(s => s.body.text);
    const kennung = '[Anrufer: Ernst oder Renate, nicht Julian, Ort: St. Georgen] ';
    assert.ok(texte[0].startsWith(kennung) && texte[1].startsWith(kennung));
    assert.match(texte[0], /nie die der WG.*Auftrag: Licht im Wohnzimmer aus$/);
    assert.match(texte[1], /Gemeint ist die WG\. Auftrag: Licht im Wohnzimmer aus$/);
    assert.strictEqual(texte[2], 'Licht im Wohnzimmer aus');
  } finally { srv.close(); }
});
