/**
 * 28.12.: Der Aufräumer des HTTP-Servers löschte nach 10 Minuten auch den TTS-Cache und die Ersatzansage.
 * Run with: node --test test/audio-cleanup.test.js
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { cleanupOldFiles } = require('../lib/http-server');

test('Alte Tondateien weg, TTS-Cache und Ersatzansage bleiben', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audio-'));
  const alt = new Date(Date.now() - 3600000);
  for (const f of ['tts-1.wav', 'audio_1.wav', 'cache-el-abc.mp3', 'ersatz-hinweis.mp3', 'neu.wav']) {
    fs.writeFileSync(path.join(dir, f), 'x');
    if (f !== 'neu.wav') fs.utimesSync(path.join(dir, f), alt, alt);
  }
  await cleanupOldFiles(dir, 600000);
  assert.deepStrictEqual(fs.readdirSync(dir).sort(), ['cache-el-abc.mp3', 'ersatz-hinweis.mp3', 'neu.wav']);
});
