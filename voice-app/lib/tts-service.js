/**
 * Text-to-Speech Service
 * Generates speech audio files and returns URLs for FreeSWITCH playback.
 *
 * SPRACHDIENST_URL set: the WG's central speech service speaks (ElevenLabs or its own substitute, own cache,
 * see BashScripts claudeProjects/sprachdienst). Everything below is then only the emergency path.
 *
 * ElevenLabs first; if that fails (quota used up, key invalid, outage) the
 * same text goes to Home Assistant TTS (default tts.google_translate_en_com, Deutsch – HA-Cloud seit 23.12. weg).
 * After a quota/auth error ElevenLabs is skipped for TTS_ELEVENLABS_PAUSE_MIN
 * minutes (default 30) so calls don't wait for a request that will fail.
 *   TTS_FALLBACK=homeassistant|none   HA_TTS_ENGINE, HA_TTS_LANGUAGE, HA_TTS_VOICE
 *
 * Cache: every text up to TTS_CACHE_MAX_CHARS (default 400) is stored once per
 * provider+voice as cache-<provider>-<hash>.mp3 in the audio dir (a volume),
 * so fixed phrases (greetings, menus, "Einen Moment") cost credits only once.
 * Unused cache files go after TTS_CACHE_DAYS (default 30). TTS_CACHE=off.
 */

const axios = require('axios');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');
const { spawnSync } = require('child_process');

// Lautstärke je Stimme nach der Sprachsynthese (Julian 23.12.: Gänsehaut flüstert zu leise).
// Gesetzt aus dem Telefonbuch/agent.json (tts_gain_db); steckt im Cache-Schlüssel.
const VOICE_GAIN = new Map();
function setVoiceGain(voiceId, db) {
  const n = Number(db);
  if (voiceId && Number.isFinite(n) && n !== 0) VOICE_GAIN.set(voiceId, Math.max(-20, Math.min(20, n)));
}
function voiceKey(voiceId) {
  const g = VOICE_GAIN.get(voiceId);
  return g ? voiceId + '@' + g + 'dB-L2' : voiceId;   // L2: Begrenzer bei −2 dBFS
}
/** mp3 lauter/leiser machen, mit Begrenzer gegen Übersteuern; ohne ffmpeg unverändert */
function applyGain(data, db) {
  if (!db) return data;
  const r = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-i', 'pipe:0',
    '-af', 'volume=' + db + 'dB,alimiter=limit=0.79:level=false', '-f', 'mp3', '-b:a', '96k', 'pipe:1'],
  { input: Buffer.from(data), maxBuffer: 64 * 1024 * 1024 });
  if (r.status === 0 && r.stdout && r.stdout.length > 1000) return r.stdout;
  logger.warn('TTS gain failed, using original', { db, error: (r.error && r.error.message) || String(r.stderr || '').slice(0, 200) });
  return data;
}

const ELEVENLABS_API_KEY = process.env.ELEVENLABS_API_KEY;
const ELEVENLABS_API_URL = 'https://api.elevenlabs.io/v1';
const ELEVENLABS_TIMEOUT_MS = Number(process.env.TTS_ELEVENLABS_TIMEOUT_MS) || 15000;

// Default voice IDs (can be customized)
const DEFAULT_VOICE_ID = 'JAgnJveGGUh4qy4kh6dF'; // Morpheus voice
const MODEL_ID = 'eleven_turbo_v2_5'; // Fast, low-latency, multilingual model

// Audio output directory (set via setAudioDir)
let audioDir = path.join(__dirname, '../audio-temp');

/**
 * Set the audio output directory
 * @param {string} dir - Absolute path to audio directory
 */
function setAudioDir(dir) {
  audioDir = dir;

  // Create directory if it doesn't exist
  if (!fs.existsSync(audioDir)) {
    fs.mkdirSync(audioDir, { recursive: true });
    logger.info('Created audio directory', { path: audioDir });
  }
}

/**
 * Generate unique filename for audio file
 * @param {string} text - Text being converted
 * @returns {string} Filename (without path)
 */
function generateFilename(text, ext = 'mp3') {
  // Hash text to create unique identifier
  const hash = crypto.createHash('md5').update(text).digest('hex').substring(0, 8);
  const timestamp = Date.now();
  return `tts-${timestamp}-${hash}.${ext}`;
}

/**
 * Convert text to speech using ElevenLabs API
 * @param {string} text - Text to convert to speech
 * @param {string} voiceId - ElevenLabs voice ID (optional)
 * @returns {Promise<string>} HTTP URL to audio file
 */
const PAUSE_MS = (Number(process.env.TTS_ELEVENLABS_PAUSE_MIN) || 30) * 60000;
let elevenLabsPausedUntil = 0;

const CACHE_ON = process.env.TTS_CACHE !== 'off';
const CACHE_MAX_CHARS = Number(process.env.TTS_CACHE_MAX_CHARS) || 400;
const CACHE_DAYS = Number(process.env.TTS_CACHE_DAYS) || 30;

function fileUrl(filename) {
  return `http://127.0.0.1:3000/audio-files/${filename}`;
}

/** Write audio (atomically, so playback never sees half a file) and return its URL */
function saveAudio(text, data, filename) {
  filename = filename || generateFilename(text);
  const target = path.join(audioDir, filename);
  const tmp = target + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, data);
  fs.renameSync(tmp, target);
  return fileUrl(filename);
}

/** Cache file name for this text with this provider/voice, or null if not cached */
function cacheName(provider, voice, text) {
  if (!CACHE_ON || !text || text.length > CACHE_MAX_CHARS) return null;
  const hash = crypto.createHash('sha1').update([provider, voice, MODEL_ID, text.trim()].join('|'))
    .digest('hex').substring(0, 20);
  return `cache-${provider}-${hash}.mp3`;
}

/** URL of a cached file (and mark it as used), or null */
function cacheGet(name) {
  if (!name) return null;
  const p = path.join(audioDir, name);
  try {
    const now = new Date();
    fs.utimesSync(p, now, now);
    logger.info('Speech from cache', { file: name });
    return fileUrl(name);
  } catch {
    return null;
  }
}

function haVoiceKey() {
  return (process.env.HA_TTS_ENGINE || 'tts.google_translate_en_com') + '/' +
    (process.env.HA_TTS_LANGUAGE || 'de') + '/' + (process.env.HA_TTS_VOICE || '');
}

/** Home Assistant TTS: POST /api/tts_get_url, then fetch the MP3 */
async function generateSpeechHA(text, cacheFile = cacheName('ha', haVoiceKey(), text)) {
  const cached = cacheGet(cacheFile);
  if (cached) return cached;
  const { HA_URL, HA_TOKEN } = process.env;
  if (!HA_URL || !HA_TOKEN) throw new Error('HA_URL/HA_TOKEN not configured');
  const base = HA_URL.replace(/\/$/, '');
  const headers = { Authorization: 'Bearer ' + HA_TOKEN };
  const startTime = Date.now();
  const body = {
    engine_id: process.env.HA_TTS_ENGINE || 'tts.google_translate_en_com',
    message: text,
    language: process.env.HA_TTS_LANGUAGE || 'de'
  };
  if (process.env.HA_TTS_VOICE) body.options = { voice: process.env.HA_TTS_VOICE };
  const res = await axios.post(base + '/api/tts_get_url', body, { headers, timeout: 15000 });
  const audio = await axios.get(base + res.data.path, { headers, timeout: 15000, responseType: 'arraybuffer' });
  const url = saveAudio(text, audio.data, cacheFile);
  logger.info('Speech generation successful (Home Assistant)', {
    engine: body.engine_id, latency: Date.now() - startTime, textLength: text.length
  });
  return url;
}

// Zentraler Sprachdienst (Julian, 26.12.). Er kennt Namen statt Voice-IDs; die Zuordnung kommt aus /stimmen.
const SPRACHDIENST_PAUSE_MS = 60000;
let sprachdienstPausedUntil = 0;
let stimmen = null;   // Voice-ID → Name

async function stimmeName(base, voiceId) {
  if (!stimmen || !stimmen.has(voiceId)) {
    const { data } = await axios.get(base + '/stimmen', { timeout: 3000 });
    const neu = new Map();
    // Varianten teilen sich eine ID: es gilt die mit dem Modell der Voice-App
    for (const [name, s] of Object.entries(data)) if (s.modell === MODEL_ID && !neu.has(s.id)) neu.set(s.id, name);
    stimmen = neu;
  }
  return stimmen.get(voiceId);
}

/** URL der Sprachdatei, oder null → Notweg (eigene Kette) */
async function generateSpeechSprachdienst(text, voiceId, info) {
  const base = (process.env.SPRACHDIENST_URL || '').replace(/\/$/, '');
  if (!base || Date.now() < sprachdienstPausedUntil) return null;
  const startTime = Date.now();
  try {
    const stimme = await stimmeName(base, voiceId);
    if (!stimme) {
      logger.warn('Stimme fehlt im Sprachdienst, eigene Kette', { voiceId });
      return null;
    }
    // Der Dienst braucht bis zum Ersatz 3 s + 1 s je 50 Zeichen, dann spricht Piper noch
    const res = await axios.post(base + '/tts', JSON.stringify({ text, stimme, rate: 16000 }),
      { responseType: 'arraybuffer', timeout: 10000 + text.length * 30 });
    const quelle = res.headers['x-quelle'];
    if (quelle === 'ersatz' && info) info.fallback = true;
    const url = saveAudio(text, res.data, generateFilename(text, 'wav'));
    logger.info('Speech generation successful (Sprachdienst)', { stimme, quelle, latency: Date.now() - startTime, textLength: text.length });
    return url;
  } catch (err) {
    // 4xx betrifft nur diese Anfrage (vielleicht heißt die Stimme jetzt anders: Liste neu holen); sonst ist der Dienst weg
    if (err.response && err.response.status < 500) stimmen = null;
    else sprachdienstPausedUntil = Date.now() + SPRACHDIENST_PAUSE_MS;
    logger.warn('Sprachdienst ausgefallen, eigene Kette', { error: err.message, latency: Date.now() - startTime });
    return null;
  }
}

/**
 * Speech for `text`: Sprachdienst, else ElevenLabs, falling back to Home Assistant TTS
 * @param {object} [info] - wird gefüllt: info.fallback = true, wenn die Ersatzstimme (HA) gesprochen hat
 * @returns {Promise<string>} HTTP URL to audio file
 */
async function generateSpeech(text, voiceId = DEFAULT_VOICE_ID, info = null) {
  const zentral = await generateSpeechSprachdienst(text, voiceId, info);
  if (zentral) return zentral;
  const fallback = (process.env.TTS_FALLBACK || 'homeassistant') !== 'none';
  const viaHA = (t) => { if (info) info.fallback = true; return generateSpeechHA(t); };
  const elFile = cacheName('el', voiceKey(voiceId), text);
  const cached = cacheGet(elFile);
  if (cached) return cached;
  if (fallback && Date.now() < elevenLabsPausedUntil) return viaHA(text);
  try {
    return await generateSpeechElevenLabs(text, voiceId, elFile);
  } catch (err) {
    if (!fallback) throw err;
    if (err.pauseElevenLabs) {
      elevenLabsPausedUntil = Date.now() + PAUSE_MS;
      logger.warn('ElevenLabs paused, using Home Assistant TTS', { minutes: PAUSE_MS / 60000, reason: err.message });
    }
    try {
      return await viaHA(text);
    } catch (haErr) {
      logger.error('Home Assistant TTS failed too', { error: haErr.message });
      throw err;
    }
  }
}

// Ersatzansage (Julian 14.12., wörtlich abgestimmt mit freepbx): springt die Ersatzstimme ein, sagt das
// Fräulein das einmal pro Anruf vorab. Liegt als feste Datei vor (nicht im Cache, wird nie aufgeräumt),
// weil das Fräulein selbst über ElevenLabs spricht und im Ausfall nicht live erzeugt werden kann.
const ERSATZ_TEXT = 'Hallo, ich bin das Fräulein vom Amt und ich bin hier Ersatz für die richtige Stimme von ElevenLabs.';
const ERSATZ_VOICE = process.env.ERSATZ_VOICE_ID || 'DUAKkudcC2PI6KEqJ60K';   // Fräulein (Haunting Hector)
const ERSATZ_FILE = 'ersatz-hinweis.mp3';

/** URL der Ersatzansage, oder null, wenn sie (noch) nicht erzeugt ist */
function ersatzHinweisUrl() {
  return fs.existsSync(path.join(audioDir, ERSATZ_FILE)) ? fileUrl(ERSATZ_FILE) : null;
}

/** Ersatzansage einmal in der Fräulein-Stimme erzeugen (beim Start; vorhandene Datei bleibt) */
async function ersatzHinweisVorbereiten({ force = false } = {}) {
  if (!force && ersatzHinweisUrl()) return ersatzHinweisUrl();
  try {
    await generateSpeechElevenLabs(ERSATZ_TEXT, ERSATZ_VOICE, ERSATZ_FILE);
    logger.info('Ersatzansage erzeugt', { file: ERSATZ_FILE });
    return ersatzHinweisUrl();
  } catch (err) {
    logger.warn('Ersatzansage nicht erzeugt', { error: err.message });
    return null;
  }
}

async function generateSpeechElevenLabs(text, voiceId = DEFAULT_VOICE_ID, cacheFile = null) {
  const startTime = Date.now();

  try {
    if (!ELEVENLABS_API_KEY) {
      throw new Error('ELEVENLABS_API_KEY environment variable not set');
    }

    logger.info('Generating speech with ElevenLabs', {
      textLength: text.length,
      voiceId,
      model: MODEL_ID
    });

    // Call ElevenLabs API
    const response = await axios({
      method: 'POST',
      url: `${ELEVENLABS_API_URL}/text-to-speech/${voiceId}`,
      headers: {
        'Accept': 'audio/mpeg',
        'Content-Type': 'application/json',
        'xi-api-key': ELEVENLABS_API_KEY
      },
      data: {
        text,
        model_id: MODEL_ID,
        voice_settings: {
          stability: 0.5,
          similarity_boost: 0.75,
          style: 0.0,
          use_speaker_boost: true
        }
      },
      responseType: 'arraybuffer',
      timeout: ELEVENLABS_TIMEOUT_MS   // hängt der Dienst, muss die Ersatzstimme drankommen
    });

    const audioUrl = saveAudio(text, applyGain(response.data, VOICE_GAIN.get(voiceId)), cacheFile);

    const latency = Date.now() - startTime;
    const fileSize = response.data.length;

    logger.info('Speech generation successful', {
      fileSize,
      latency,
      textLength: text.length
    });

    return audioUrl;

  } catch (error) {
    const latency = Date.now() - startTime;

    logger.error('Speech generation failed', {
      error: error.message,
      latency,
      textLength: text?.length,
      responseStatus: error.response?.status,
      responseData: error.response?.data?.toString()
    });

    // Handle specific errors
    const status = error.response?.status;
    if (!ELEVENLABS_API_KEY || status === 401 || status === 402 ||
        /quota/i.test(String(error.response?.data || ''))) {
      const e = new Error(!ELEVENLABS_API_KEY ? 'ElevenLabs API key missing'
        : /quota/i.test(String(error.response?.data || '')) ? 'ElevenLabs quota exceeded'
          : 'ElevenLabs API authentication failed - check API key');
      e.pauseElevenLabs = true;
      throw e;
    } else if (status === 429) {
      throw new Error('ElevenLabs API rate limit exceeded');
    } else if (error.response?.status === 400) {
      throw new Error('Invalid request to ElevenLabs API');
    }

    throw new Error(`TTS generation failed: ${error.message}`);
  }
}

/**
 * Clean up old audio files (older than specified age)
 * @param {number} maxAgeMs - Maximum age in milliseconds (default: 1 hour)
 */
function cleanupOldFiles(maxAgeMs = 60 * 60 * 1000) {
  try {
    const now = Date.now();
    const files = fs.readdirSync(audioDir);

    let deletedCount = 0;
    files.forEach(file => {
      let limit;
      if (file.startsWith('tts-') && /\.(mp3|wav)$/.test(file)) limit = maxAgeMs;
      else if (file.startsWith('cache-') && file.endsWith('.mp3')) limit = CACHE_DAYS * 86400000;
      else if (file.endsWith('.tmp')) limit = maxAgeMs;
      else return;

      const filepath = path.join(audioDir, file);
      const stats = fs.statSync(filepath);
      const age = now - stats.mtimeMs;

      if (age > limit) {
        fs.unlinkSync(filepath);
        deletedCount++;
      }
    });

    if (deletedCount > 0) {
      logger.info('Cleaned up old audio files', { deletedCount });
    }

  } catch (error) {
    logger.warn('Failed to cleanup old audio files', { error: error.message });
  }
}

/**
 * Get list of available ElevenLabs voices
 * @returns {Promise<Array>} Array of voice objects
 */
async function getAvailableVoices() {
  try {
    if (!ELEVENLABS_API_KEY) {
      throw new Error('ELEVENLABS_API_KEY environment variable not set');
    }

    const response = await axios({
      method: 'GET',
      url: `${ELEVENLABS_API_URL}/voices`,
      headers: {
        'xi-api-key': ELEVENLABS_API_KEY
      }
    });

    return response.data.voices;

  } catch (error) {
    logger.error('Failed to fetch available voices', { error: error.message });
    throw error;
  }
}

// Initialize audio directory
setAudioDir(audioDir);

// Setup periodic cleanup (every 30 minutes)
setInterval(() => {
  cleanupOldFiles();
}, 30 * 60 * 1000).unref();

function _resetPause() { elevenLabsPausedUntil = 0; sprachdienstPausedUntil = 0; stimmen = null; }

module.exports = {
  setVoiceGain,
  applyGain,
  voiceKey,
  generateSpeech,
  ersatzHinweisUrl,
  ersatzHinweisVorbereiten,
  ERSATZ_TEXT,
  generateSpeechHA,
  _resetPause,
  setAudioDir,
  cleanupOldFiles,
  getAvailableVoices
};
