/**
 * Speech-to-Text client
 * Converts audio buffers (L16 PCM from FreeSWITCH) to text.
 *
 * STT_PROVIDER=openai (default)  OpenAI Whisper, needs OPENAI_API_KEY
 * STT_PROVIDER=homeassistant     Home Assistant's STT API (e.g. Home Assistant
 *                                Cloud), needs HA_URL + HA_TOKEN; provider entity
 *                                via HA_STT_PROVIDERS / HA_STT_PROVIDER (default stt.elevenlabs_sprache_zu_text)
 */

const axios = require("axios");
const OpenAI = require("openai");
const WaveFile = require("wavefile").WaveFile;
const fs = require("fs");
const path = require("path");

// Lazy-initialized OpenAI client
let openai = null;

function getOpenAIClient() {
  if (!openai) {
    if (!process.env.OPENAI_API_KEY) {
      console.warn("[WHISPER] OPENAI_API_KEY not set - STT will not work");
      return null;
    }
    openai = new OpenAI({
      apiKey: process.env.OPENAI_API_KEY,
      // No retries: on the phone a quick, clear error beats 30s of silence
      // (the SDK retries 429 "no credits" and then reports "Connection error")
      maxRetries: 0,
      timeout: 20000
    });
  }
  return openai;
}

/**
 * Convert L16 PCM buffer to WAV format for Whisper API
 * @param {Buffer} pcmBuffer - Raw L16 PCM audio data
 * @param {number} sampleRate - Sample rate (default: 8000 Hz for telephony)
 * @returns {Buffer} WAV file buffer
 */
function pcmToWav(pcmBuffer, sampleRate = 8000) {
  const wav = new WaveFile();

  // Convert Buffer to Int16Array for wavefile library
  const samples = new Int16Array(pcmBuffer.buffer, pcmBuffer.byteOffset, pcmBuffer.length / 2);

  // Create WAV from raw PCM data
  wav.fromScratch(1, sampleRate, "16", samples);

  return Buffer.from(wav.toBuffer());
}

/**
 * Transcribe audio using OpenAI Whisper API
 * @param {Buffer} audioBuffer - Audio data (either WAV or raw PCM)
 * @param {Object} options - Transcription options
 * @param {string} options.format - Input format: "wav" or "pcm" (default: "pcm")
 * @param {number} options.sampleRate - Sample rate for PCM (default: 8000)
 * @param {string} options.language - Language code (default: "de")
 * @returns {Promise<string>} Transcribed text
 */
async function transcribe(audioBuffer, options = {}) {
  if (process.env.STT_PROVIDER === "homeassistant") {
    return transcribeHomeAssistant(audioBuffer, options);
  }
  return transcribeOpenAI(audioBuffer, options);
}

async function transcribeOpenAI(audioBuffer, options = {}) {

  const {
    format = "pcm",
    sampleRate = 8000,
    language = "de"
  } = options;

  const client = getOpenAIClient();
  if (!client) {
    throw new Error("OpenAI API key not configured");
  }

  // Convert PCM to WAV if needed
  let wavBuffer;
  if (format === "pcm") {
    wavBuffer = pcmToWav(audioBuffer, sampleRate);
  } else {
    wavBuffer = audioBuffer;
  }

  // Write to temp file (Whisper API requires a file)
  const tempFile = path.join("/tmp", "whisper-" + Date.now() + ".wav");
  fs.writeFileSync(tempFile, wavBuffer);

  try {
    const transcription = await client.audio.transcriptions.create({
      file: fs.createReadStream(tempFile),
      model: "whisper-1",
      language: language,
      response_format: "text"
    });

    const timestamp = new Date().toISOString();
    console.log("[" + timestamp + "] WHISPER Transcribed: " + (options.diskret ? "(" + transcription.length + " Zeichen)" : transcription.substring(0, 100) + (transcription.length > 100 ? "..." : "")));

    return transcription;
  } finally {
    // Clean up temp file
    try {
      fs.unlinkSync(tempFile);
    } catch (e) {
      // Ignore cleanup errors
    }
  }
}

/**
 * Transcribe via Home Assistant's STT API (POST /api/stt/<provider>)
 */
// Ausweichkette (23.12.: HA-Cloud-Abo ausgelaufen, stt.home_assistant_cloud lieferte nur noch result=error).
// HA_STT_PROVIDERS="a,b" (sonst HA_STT_PROVIDER); „openai“ als Eintrag = OpenAI Whisper, „sprachdienst“ = zentraler Dienst. Ein ausgefallener
// Anbieter wird STT_SKIP_MIN Minuten übersprungen; sind alle aus, werden trotzdem alle versucht.
const STT_SKIP_MS = (Number(process.env.STT_SKIP_MIN) || 10) * 60000;
const sttDownUntil = new Map();

function sttProviders() {
  return String(process.env.HA_STT_PROVIDERS || process.env.HA_STT_PROVIDER || "stt.elevenlabs_sprache_zu_text")
    .split(",").map(s => s.trim()).filter(Boolean);
}

// Unser Whisper-Container (1 GB) lief bei gleichzeitigen Anfragen ins Speicherlimit (26.12.): immer nur eine zur Zeit
let whisperReihe = Promise.resolve();
function einzeln(anfrage) {
  const lauf = whisperReihe.then(anfrage);
  whisperReihe = lauf.catch(() => {});
  return lauf;
}

async function transcribeHomeAssistant(audioBuffer, options = {}) {
  const all = sttProviders();
  const now = Date.now();
  const up = all.filter(p => !(sttDownUntil.get(p) > now));
  let lastErr;
  for (const provider of (up.length ? up : all)) {
    try {
      const text = provider === "openai"
        ? await transcribeOpenAI(audioBuffer, options)
        : provider === "sprachdienst" ? await transcribeSprachdienst(audioBuffer, options)
        : provider.includes("whisper") ? await einzeln(() => transcribeHaProvider(provider, audioBuffer, options))
        : await transcribeHaProvider(provider, audioBuffer, options);
      if (sttDownUntil.has(provider)) {
        sttDownUntil.delete(provider);
        console.log("[" + new Date().toISOString() + "] STT " + provider + " geht wieder");
      }
      return text;                        // leerer Text ist kein Fehler (Stille)
    } catch (err) {
      lastErr = err;
      sttDownUntil.set(provider, Date.now() + STT_SKIP_MS);
      console.error("[" + new Date().toISOString() + "] STT AUSFALL " + provider + ": " + err.message +
        " – " + STT_SKIP_MS / 60000 + " min übersprungen" + (all.length > 1 ? ", nächster Anbieter" : ""));
    }
  }
  throw lastErr;
}

/** Zentraler Sprachdienst der WG (SPRACHDIENST_URL); weicht selbst auf Whisper aus */
async function transcribeSprachdienst(audioBuffer, { format = "pcm", sampleRate = 8000, diskret } = {}) {
  if (!process.env.SPRACHDIENST_URL) throw new Error("SPRACHDIENST_URL fehlt");
  const res = await axios.post(process.env.SPRACHDIENST_URL.replace(/\/$/, "") + "/stt",
    format === "pcm" ? pcmToWav(audioBuffer, sampleRate) : audioBuffer,
    { timeout: 20000, headers: { "Content-Type": "audio/wav" } });
  if (!res.data || typeof res.data.text !== "string") throw new Error("Sprachdienst: unerwartete Antwort");
  const text = res.data.text.trim();
  console.log("[" + new Date().toISOString() + "] STT (sprachdienst/" + res.data.quelle + ") Transcribed: " + (diskret ? "(" + text.length + " Zeichen)" : text.substring(0, 100)));
  return text;
}

async function transcribeHaProvider(provider, audioBuffer, options = {}) {
  const { format = "pcm", sampleRate = 8000, language = "de", diskret } = options;
  const { HA_URL, HA_TOKEN } = process.env;
  if (!HA_URL || !HA_TOKEN) {
    throw new Error("HA_URL/HA_TOKEN not configured");
  }

  const wavBuffer = format === "pcm" ? pcmToWav(audioBuffer, sampleRate) : audioBuffer;
  // stt.faster_whisper kennt nur „de“, die Cloud-Anbieter nur „de-DE“
  const locale = language.includes("-") || provider.includes("whisper") ? language : language + "-" + language.toUpperCase();

  let res;
  try {
    res = await axios.post(HA_URL.replace(/\/$/, "") + "/api/stt/" + provider, wavBuffer, {
      timeout: 20000,
      headers: {
        Authorization: "Bearer " + HA_TOKEN,
        "Content-Type": "audio/wav",
        "X-Speech-Content": "format=wav; codec=pcm; sample_rate=" + sampleRate +
          "; bit_rate=16; channel=1; language=" + locale
      }
    });
  } catch (err) {
    // Same shape as OpenAI errors, so callers can report status/code
    const e = new Error("Home Assistant STT failed: " + (err.response ? "HTTP " + err.response.status : err.message));
    e.status = err.response && err.response.status;
    e.code = err.code;
    throw e;
  }

  if (!res.data || res.data.result !== "success") {
    throw new Error("Home Assistant STT: " + JSON.stringify(res.data));
  }
  const text = (res.data.text || "").trim();   // faster-whisper stellt ein Leerzeichen voran
  console.log("[" + new Date().toISOString() + "] STT (" + provider + ") Transcribed: " + (diskret ? "(" + text.length + " Zeichen)" : text.substring(0, 100)));
  return text;
}

/**
 * Check if speech-to-text is configured and available
 * @returns {boolean} True if the selected provider has its credentials
 */
function isAvailable() {
  if (process.env.STT_PROVIDER === "homeassistant") {
    return !!(process.env.HA_URL && process.env.HA_TOKEN);
  }
  return !!process.env.OPENAI_API_KEY;
}

module.exports = {
  transcribe,
  transcribeHomeAssistant,
  sttProviders,
  _sttDownUntil: sttDownUntil,
  pcmToWav,
  isAvailable
};
