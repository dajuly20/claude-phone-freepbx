/**
 * Extension Config ("Telefonbuch")
 *
 * Loads the YAML phone book defined inline in docker-compose.yml
 * (configs.telefonbuch → /app/config/extensions.yml) and turns it into
 * device objects compatible with device-registry.
 *
 * Extension types:
 *   operator    - Claude switchboard, transfers via SIP REFER
 *   host        - check host, offer Wake-on-LAN, then talk to its Claude
 *   claude      - talk directly to a claude-api-server (agent URL)
 *   placeholder - speak a message and hang up
 *   empfang     - take calls for one person (empfang.js)
 *
 * hotline: <ordner>  (bei type claude) – Charakter aus HOTLINES_DIR/<ordner>/agent.json
 *   (Begrüßung, Prompt, Stimmvorschlag; Bögen aus shared-wg-telefonie/hotlines). Werte im
 *   Telefonbuch (greeting, prompt, voice) haben Vorrang.
 */

const fs = require('fs');
const YAML = require('yaml');
const logger = require('./logger');

const CONFIG_PATH = process.env.EXTENSIONS_CONFIG || '/app/config/extensions.yml';
const TYPES = ['operator', 'host', 'claude', 'placeholder', 'guest', 'empfang'];
const HOTLINES_DIR = process.env.HOTLINES_DIR || '/app/hotlines';

// Für alle Hotlines: so geht es zurück ins Menü und so wird aufgelegt
const hotlineMarkers = (maxWords) => 'Zurück ins Hotline-Menü (der Anrufer sagt „zurück“, „Menü“ oder „Stern“): kurz ' +
  'verabschieden und zusätzlich eine eigene Zeile "🔀 TRANSFER: 40" schreiben. Soll das Gespräch enden ' +
  '(laut deiner Rolle oder der Anrufer verabschiedet sich): eine eigene Zeile "📴 AUFLEGEN" schreiben. Die VOICE_RESPONSE steht in einer einzigen ' +
  'Zeile mit höchstens ' + maxWords + ' Wörtern – Verse eines Gedichts mit „…“ trennen, keine Zeilenumbrüche.';

/** agent.json "vortraege": {key: {titel, datei}} → {key: {titel, strophen: [..]}} (Strophen = Absätze der Textdatei) */
function loadVortraege(dir, spec) {
  const out = {};
  for (const [key, v] of Object.entries(spec || {})) {
    try {
      const text = fs.readFileSync(require('path').join(HOTLINES_DIR, String(dir), v.datei), 'utf8');
      const strophen = text.split(/\n\s*\n/).map(t => t.trim()).filter(Boolean);
      if (strophen.length) out[key] = { titel: v.titel || key, strophen };
    } catch (err) {
      logger.warn('Vortrag missing', { hotline: dir, key, error: err.message });
    }
  }
  return out;
}

/** Hotline character from agent.json → { greeting, prompt, voice, name } */
function loadHotline(dir) {
  const file = require('path').join(HOTLINES_DIR, String(dir), 'agent.json');
  const a = JSON.parse(fs.readFileSync(file, 'utf8'));
  const vortraege = loadVortraege(dir, a.vortraege);
  const keys = Object.keys(vortraege);
  const vortragHint = keys.length ? 'Wortgetreu hinterlegte Vorträge: ' +
    keys.map(k => '„' + vortraege[k].titel + '“ → eigene Zeile "📜 VORTRAG: ' + k + '"').join('; ') +
    '. Für einen solchen Vortrag schreibst du nur die Zeile und als VOICE_RESPONSE eine kurze, leise Einleitung ' +
    '(ein Satz) – den Text selbst trägt die Anlage danach vollständig vor. Nie selbst zitieren oder kürzen.' : '';
  return {
    name: a.name,
    greeting: a.begruessung,
    voice: a.voice_id_vorschlag,
    prompt: [a.prompt_allgemein, a.prompt, vortragHint, hotlineMarkers(Number(a.max_worte) || 60)].filter(Boolean).join('\n\n'),
    max_voice_words: Number(a.max_worte) || undefined,   // längere Antworten (Gänsehaut-Gedichte, 23.12.)
    vad_rms_min: a.vad_rms_min, vad_peak_min: a.vad_peak_min,
    barge_in: a.barge_in === false ? false : undefined,   // false: nur per Taste unterbrechbar (Gänsehaut 23.12.)   // eigene Sprach-Schwelle (geflüsterte Stichwörter)
    transfer_targets: ['40'],
    star_hash: true, star_target: '40',   // ✱ zurück ins Hotline-Menü, # Bug/Wunsch
    after_hangup: false,                  // aufgelegt = Gespräch vorbei (kein Rückruf)
    vortraege: keys.length ? vortraege : undefined,
    vortrag_schluss: a.vortrag_schluss,
    thinking_phrases: Array.isArray(a.denksprueche) && a.denksprueche.length ? a.denksprueche : undefined,  // eigene Denk-Sprüche (Messias 22.12.)
    wait_texts: Array.isArray(a.zwischenansagen) && a.zwischenansagen.length ? a.zwischenansagen : undefined,  // eigene Zwischenansagen (23.12.)
    tts_gain_db: a.tts_gain_db                 // lauter/leiser nach der TTS (Gänsehaut 23.12.)
  };
}

function exists() {
  return fs.existsSync(CONFIG_PATH);
}

function load() {
  const raw = YAML.parse(fs.readFileSync(CONFIG_PATH, 'utf8')) || {};
  const defaults = raw.defaults || {};
  const hosts = raw.hosts || {};
  const directory = raw.directory || {};
  const devices = {};

  for (const [ext, entry] of Object.entries(raw.extensions || {})) {
    const extension = String(ext);
    const type = entry.type || 'claude';

    if (!TYPES.includes(type)) {
      logger.warn('Unknown extension type, skipping', { extension, type });
      continue;
    }
    if (!entry.password) {
      // z.B. neue Nebenstelle, die in FreePBX noch nicht angelegt ist (EXT_<N>_PASSWORD leer)
      logger.warn('Extension has no password, skipping', { extension });
      continue;
    }
    if (entry.hotline) {
      try {
        const h = loadHotline(entry.hotline);
        for (const [k, v] of Object.entries(h)) if (entry[k] === undefined && v !== undefined && v !== null && v !== '') entry[k] = v;
      } catch (err) {
        logger.warn('Hotline character missing, skipping', { extension, hotline: entry.hotline, error: err.message });
        continue;
      }
    }
    if (type === 'host' && !hosts[entry.host]) {
      logger.warn('Extension references unknown host, skipping', { extension, host: entry.host });
      continue;
    }

    devices[extension] = {
      ...entry,
      thinking_phrases: entry.thinking_phrases || entry.thinkingPhrases,   // beide Schreibweisen im Telefonbuch
      name: entry.name || extension,
      extension,
      type,
      authId: entry.auth_id || extension,
      password: entry.password,
      voiceId: entry.voice || defaults.voice,
      prompt: entry.prompt,
      sipDomain: defaults.sip_domain,
      hostConfig: type === 'host' ? { id: entry.host, ...hosts[entry.host] } : null
    };
  }

  // Lautstärke je Stimme an die Sprachsynthese geben (tts_gain_db im Telefonbuch oder agent.json)
  try {
    const tts = require('./tts-service');
    for (const d of Object.values(devices)) if (d.tts_gain_db) tts.setVoiceGain(d.voiceId, d.tts_gain_db);
  } catch (err) { logger.warn('TTS gain not set', { error: err.message }); }

  logger.info('Phone book loaded', {
    path: CONFIG_PATH,
    extensions: Object.keys(devices),
    hosts: Object.keys(hosts)
  });

  return { devices, hosts, directory, defaults };
}

/**
 * Phone book text for the operator prompt: all reachable targets
 * except the operator itself.
 */
function buildDirectoryText(devices, directory, selfExtension) {
  const lines = [];
  for (const device of Object.values(devices)) {
    if (device.extension === selfExtension) continue;
    lines.push('- ' + device.extension + ': ' + device.name +
      (device.description ? ' – ' + device.description : ''));
  }
  for (const [ext, name] of Object.entries(directory)) {
    lines.push('- ' + ext + ': ' + name);
  }
  return lines.join('\n');
}

module.exports = { exists, load, buildDirectoryText, loadHotline, loadVortraege, CONFIG_PATH };
