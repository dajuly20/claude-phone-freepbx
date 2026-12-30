/**
 * Mitschnitt der KI-Gespräche: Die Anlage nimmt auf (MixMonitor), wir steuern per SIP INFO, holen die Datei
 * per SSH ab und schicken sie als Sprachnachricht über Home Assistant. Hier liegt nie eine Datei.
 * An, sobald MITSCHNITT_SSH gesetzt ist (z. B. aufnahme@192.168.188.42). Nie ohne Hinweis aufnehmen (§ 201 StGB).
 */
const { execFile, spawn } = require('child_process');
const axios = require('axios');

const HINWEIS = 'Der Anruf wird aufgezeichnet.';
const MARKE_RE = /^[^\p{L}\n]*KEINE AUFNAHME[^\p{L}\n]*$/mu;
// Zusätzlich zur Marke des Agenten, damit auch beim Auflegen oder KI-Ausfall gelöscht wird; zu viel gelöscht schadet nicht
const NEIN = '(?:nicht|kein\\w*|ohne|stopp\\w*|lösch\\w*|abschalten|ausschalten|ausmachen)';
const AUF = '(?:aufzeichn|aufgezeichn|aufnahm|aufnehm|aufgenommen|mitschn|mitgeschn)\\w*';
const WIDERSPRUCH_RE = new RegExp('\\b' + NEIN + '\\b[^.?!]{0,40}' + AUF + '|' + AUF + '[^.?!]{0,40}\\b' + NEIN + '\\b', 'i');
const HOLEN_S = [2, 5, 15, 38, 60];      // Abstände; blieb der Anrufer nach uns in der Leitung, ist die Datei erst nach 40 s fertig
const SENDEN_S = [10, 60, 300, 900, 900, 900];   // HA nimmt den Ton nur 1 Stunde nach der Notiz
const MAX_BYTE = 5 * 1024 * 1024;
const log = (msg) => console.log('[' + new Date().toISOString() + '] MITSCHNITT ' + msg);
const pause = (s) => new Promise(r => setTimeout(r, s * 1000));

const an = () => !!process.env.MITSCHNITT_SSH;
const widerspruch = (t) => WIDERSPRUCH_RE.test(String(t || ''));

/** Aufnahme starten (true) oder stoppen und löschen (false). 200 = angenommen, 403 = die Anlage nimmt nicht auf */
async function signal(dialog, ein) {
  try {
    const res = await dialog.request({ method: 'INFO', headers: { Record: ein ? 'on' : 'off' } });
    log('Record: ' + (ein ? 'on' : 'off') + ' -> ' + res.status);
    return res.status === 200;
  } catch (err) {
    log('Record: ' + (ein ? 'on' : 'off') + ' fehlgeschlagen: ' + err.message);
    return false;
  }
}

function ssh(befehl, id) {
  if (!/^[\w.-]+$/.test(id)) return Promise.reject(new Error('ungültige Kennung'));
  return new Promise((ok, fehler) => execFile('ssh', ['-i', '/app/private/mitschnitt_key', '-o', 'BatchMode=yes', '-o', 'IdentitiesOnly=yes',
    '-o', 'StrictHostKeyChecking=yes', '-o', 'UserKnownHostsFile=/app/private/mitschnitt_known_hosts', '-o', 'ConnectTimeout=5',
    process.env.MITSCHNITT_SSH, befehl + ' ' + id], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 60000 },
  (err, out, stderr) => (err ? fehler(Object.assign(new Error(kurz(stderr) || err.message), { code: err.code })) : ok(out))));
}
const kurz = (b) => String(b || '').trim().slice(0, 200);

/** WAV → Ogg/Opus für die Sprachnachricht, alles im Speicher */
function umwandeln(wav) {
  return new Promise((ok, fehler) => {
    const p = spawn('ffmpeg', ['-v', 'error', '-i', 'pipe:0', '-ac', '1', '-c:a', 'libopus', '-b:a', '24k', '-f', 'ogg', 'pipe:1']);
    const teile = [];
    let text = '';
    p.on('error', fehler);
    p.stdin.on('error', () => {});     // bricht ffmpeg ab, meldet das 'close'
    p.stdout.on('data', d => teile.push(d));
    p.stderr.on('data', d => { text += d; });
    p.on('close', code => (code ? fehler(new Error('ffmpeg: ' + kurz(text))) : ok(Buffer.concat(teile))));
    p.stdin.end(wav);
  });
}

/** @returns {Promise<Buffer|null>} Ogg/Opus oder null, wenn es keine Aufnahme gibt */
async function holen(id) {
  for (const [i, s] of HOLEN_S.entries()) {
    await module.exports.pause(s);
    try {
      const ogg = await umwandeln(await module.exports.ssh('holen', id));
      if (ogg.length > MAX_BYTE) throw new Error('zu groß: ' + ogg.length + ' Byte');
      return ogg;
    } catch (err) {
      log('holen (' + (err.code || '-') + '): ' + err.message);
      if (err.code === 4 || err.code === 2) return null;      // keine Aufnahme, ungültig
      if (err.code !== 3 && i >= 2) return null;             // nur „läuft noch“ (3) ist längeres Warten wert
    }
  }
  return null;
}

async function loeschen(id) {
  try {
    await module.exports.ssh('loeschen', id);
    log('auf der Anlage gelöscht');
  } catch (err) {
    log('löschen fehlgeschlagen, die Anlage räumt nach 24 h auf: ' + err.message);
  }
}

/** Sprachnachricht zur zugestellten Notiz, danach die Datei auf der Anlage löschen */
// shortcut: Wiederholungen leben nur im Speicher, ein Neustart in der Stunde verliert den Ton; ablegen, falls das vorkommt
async function senden(notizId, aufnahmeId, ogg, versuch = 0) {
  try {
    await axios.put((process.env.HA_URL || 'http://ha.mrz.ip') + '/api/anrufannahme/ton/' + notizId, ogg,
      { timeout: 60000, maxBodyLength: MAX_BYTE, headers: { 'X-Anruf-Schluessel': process.env.ANRUF_SCHLUESSEL, 'Content-Type': 'audio/ogg' } });
    log('Ton ' + notizId + ' zugestellt');
    await loeschen(aufnahmeId);
  } catch (err) {
    const status = err.response && err.response.status;
    const nochmal = (!status || status === 429 || status >= 500) && versuch < SENDEN_S.length;
    log('Ton ' + notizId + ' nicht zugestellt (' + (status || err.message) + ')' + (nochmal ? ', neuer Versuch' : ''));
    if (nochmal) setTimeout(() => senden(notizId, aufnahmeId, ogg, versuch + 1), SENDEN_S[versuch] * 1000).unref();
    else await loeschen(aufnahmeId);
  }
}

module.exports = { HINWEIS, MARKE_RE, an, widerspruch, signal, umwandeln, holen, loeschen, senden, ssh, pause };
