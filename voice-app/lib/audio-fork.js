const { EventEmitter } = require('node:events');
const WebSocket = require('ws');

/** FreeSWITCH liefert L16 immer little-endian. Nie raten: vertauscht gelesen ist leiser Ton stets lauter (29.12.) */
function pcmStats(buf) {
  const sampleCount = Math.floor(buf.length / 2);
  if (sampleCount <= 0) {
    return { sampleCount: 0, rms: 0, maxAbs: 0, nearZeroRatio: 1 };
  }

  let sumSquares = 0;
  let maxAbs = 0;
  let nearZero = 0;

  for (let i = 0; i < sampleCount; i++) {
    const sample = buf.readInt16LE(i * 2);
    const abs = Math.abs(sample);
    sumSquares += abs * abs;
    if (abs > maxAbs) maxAbs = abs;
    if (abs < 200) nearZero++;
  }

  const rms = Math.sqrt(sumSquares / sampleCount);
  return { sampleCount, rms, maxAbs, nearZeroRatio: nearZero / sampleCount };
}

// Adaptive VAD: noise floor = NOISE_PERCENTILE of the last NOISE_WINDOW chunks (20 ms each)
const NOISE_WINDOW = 250;
const NOISE_MIN_SAMPLES = 25;
const NOISE_PERCENTILE = 0.15;
const SPEECH_RESET_CHUNKS = 3;   // ca. 60 ms Sprache am Stück
// Ab wann ein 20-ms-Stück als Sprache zählt (Julian 23.12.: Hintergrundmusik wurde als Sprache erkannt).
// Bis 23.12.: RMS ≥ max(650, 2,5 × Grundrauschen) ODER Spitze ≥ max(2200, 2 × Grundrauschen) – eine Musikspitze reichte.
// Jetzt: RMS UND Spitze müssen über der Schwelle liegen, und eine Äußerung beginnt erst nach VAD_START_CHUNKS Stücken am Stück.
// 23.12. abends angehoben (Julian: „er unterbricht ständig“): Zuhören 1500/4500 statt 1000/3000
const VAD_RMS_MIN = Number(process.env.VAD_RMS_MIN) || 1500;
const VAD_PEAK_MIN = Number(process.env.VAD_PEAK_MIN) || 4500;
// Während der Agent spricht (Dazwischensprechen/Barge-in) gilt eine eigene, deutlich höhere Schwelle –
// auch gegen das Echo der eigenen Ansage am Lautsprecher
const BARGE_RMS_MIN = Number(process.env.BARGE_RMS_MIN) || 2500;
const BARGE_PEAK_MIN = Number(process.env.BARGE_PEAK_MIN) || 7000;
const VAD_RMS_FACTOR = Number(process.env.VAD_RMS_FACTOR) || 3;
const VAD_PEAK_FACTOR = Number(process.env.VAD_PEAK_FACTOR) || 2.5;
const VAD_START_CHUNKS = Number(process.env.VAD_START_CHUNKS) || 3;   // ca. 60 ms
const LEISE_RMS = 250;   // darunter ist es nie Sprache (wie messen() in agi-nummernplan_aufnahme.py der Anlage)
const DEBUG = /^(1|true|yes)$/i.test(process.env.AUDIO_DEBUG || '');

class AudioForkSession extends EventEmitter {
  constructor({
    ws,
    callUuid,
    sampleRate = 16000,
    endSilenceMs = Number(process.env.VAD_END_SILENCE_MS) || 1200,
    minSpeechMs = 200,   // „Ja“, „Vier“; 350 verwarf am 29.12. eine Antwort mit 340 ms
    maxUtteranceMs = 60000
  }) {
    super();
    this.ws = ws;
    this.callUuid = callUuid;
    this.sampleRate = sampleRate;

    this.endSilenceMs = endSilenceMs;
    this.minSpeechMs = minSpeechMs;
    this.maxUtteranceMs = maxUtteranceMs;

    this.captureEnabled = true;

    this._preRollChunks = [];
    this._preRollBytes = 0;
    this._preRollMaxBytes = Math.floor((this.sampleRate * 0.2) * 2);

    this._inSpeech = false;
    this._utteranceChunks = [];
    this._utteranceBytes = 0;
    this._speechBytes = 0;
    this._silenceMs = 0;

    // DEBUG: Track message counts
    this._messageCount = 0;
    this._binaryCount = 0;
    this._lastLogTime = Date.now();

    ws.on('message', (data) => this._onMessage(data));
    ws.on('close', () => {
      console.log('[AUDIO-DEBUG] WebSocket CLOSED for ' + callUuid + '. Total messages: ' + this._messageCount + ', binary: ' + this._binaryCount);
      // Aufgelegt, während der Anrufer noch sprach: den Satz trotzdem abgeben (wird noch ausgeführt)
      if (this.captureEnabled && this._inSpeech) this._finalizeUtterance('hangup');
      this.emit('close');
    });
    ws.on('error', (err) => {
      console.log('[AUDIO-DEBUG] WebSocket ERROR for ' + callUuid + ': ' + err.message);
      this.emit('error', err);
    });

    console.log('[AUDIO-DEBUG] AudioForkSession created for ' + callUuid);
  }

  setCaptureEnabled(enabled) {
    const was = this.captureEnabled;
    this.captureEnabled = Boolean(enabled);
    console.log('[AUDIO-DEBUG] setCaptureEnabled: ' + was + ' -> ' + this.captureEnabled + ' for ' + this.callUuid);
    // Fresh start either way: nothing captured before (beep, greeting echo)
    // may leak into the next utterance
    this._resetUtterance();
  }

  /**
   * Track the line's noise floor (low percentile of the last ~5 s), so a
   * noisy line (hum, speakerphone, ATA) is not taken for endless speech.
   */
  _trackNoise(buf) {
    const stats = pcmStats(buf);
    if (!this._noise) this._noise = { rms: [], max: [] };
    this._noise.rms.push(stats.rms);
    this._noise.max.push(stats.maxAbs);
    if (this._noise.rms.length > NOISE_WINDOW) {
      this._noise.rms.shift();
      this._noise.max.shift();
    }
    return stats;
  }

  _noiseFloor() {
    if (!this._noise || this._noise.rms.length < NOISE_MIN_SAMPLES) return { rms: 0, max: 0 };
    const pct = (arr) => {
      const sorted = arr.slice().sort((x, y) => x - y);
      return sorted[Math.floor(sorted.length * NOISE_PERCENTILE)];
    };
    return { rms: pct(this._noise.rms), max: pct(this._noise.max) };
  }

  _chunkDurationMs(byteLen) {
    const samples = Math.floor(byteLen / 2);
    return (samples / this.sampleRate) * 1000;
  }

  _rememberPreRoll(buf) {
    if (buf.length === 0) return;
    this._preRollChunks.push(buf);
    this._preRollBytes += buf.length;
    while (this._preRollBytes > this._preRollMaxBytes && this._preRollChunks.length > 1) {
      const removed = this._preRollChunks.shift();
      this._preRollBytes -= removed.length;
    }
  }

  _startUtteranceWithPreRoll() {
    this._inSpeech = true;
    this.emit('speechStart');
    this._utteranceChunks = [];
    this._utteranceBytes = 0;
    this._speechBytes = 0;
    this._silenceMs = 0;

    if (this._preRollChunks.length) {
      for (const chunk of this._preRollChunks) this._appendUtterance(chunk, false);
      this._preRollChunks = [];
      this._preRollBytes = 0;
    }
    console.log('[AUDIO-DEBUG] Started utterance with pre-roll for ' + this.callUuid);
  }

  _appendUtterance(buf, countsAsSpeech) {
    this._utteranceChunks.push(buf);
    this._utteranceBytes += buf.length;
    if (countsAsSpeech) this._speechBytes += buf.length;
  }

  _resetUtterance() {
    this._inSpeech = false;
    this._utteranceChunks = [];
    this._utteranceBytes = 0;
    this._speechBytes = 0;
    this._silenceMs = 0;
  }

  _finalizeUtterance(reason) {
    const durationMs = this._chunkDurationMs(this._utteranceBytes);
    const speechMs = this._chunkDurationMs(this._speechBytes);
    // Ohne die Stille am Ende: sonst fällt ein „Ja“ bei langer Satzende-Pause (Claudia 2 s) durch
    const speechRatio = durationMs > 0 ? speechMs / Math.max(speechMs, durationMs - this._silenceMs) : 0;
    const stand = this.sprechstand();

    const audio = Buffer.concat(this._utteranceChunks);
    this._resetUtterance();
    // Kurz die gemessenen Pegel festhalten – damit lassen sich VAD_* an echten Anrufen nachstellen
    const u = this._uttStats || { rms: [], peak: 0 };
    this._uttStats = null;
    const med = u.rms.length ? u.rms.slice().sort((a, b) => a - b)[Math.floor(u.rms.length / 2)] : 0;
    const fl = this._noiseFloor();
    console.log('[' + new Date().toISOString() + '] VAD Äußerung ' + this.callUuid + ': Sprache ' + Math.round(speechMs) +
      ' ms, RMS Median ' + Math.round(med) + ', Spitze ' + u.peak + ', Grundrauschen RMS ' + Math.round(fl.rms) +
      ' / Spitze ' + fl.max + ' (Schwellen RMS ' + VAD_RMS_MIN + ', Spitze ' + VAD_PEAK_MIN + ', beim Sprechen ' + BARGE_RMS_MIN + '/' + BARGE_PEAK_MIN + ')');

    console.log('[AUDIO-DEBUG] Finalizing utterance: ' + audio.length + ' bytes, ' + Math.round(durationMs) + 'ms duration, ' + Math.round(speechMs) + 'ms speech, ratio=' + speechRatio.toFixed(2) + ', reason=' + reason);

    // For DTMF-triggered finalization, be more lenient with requirements
    const isDtmfTriggered = reason === 'dtmf_trigger';
    const minSpeechRequired = isDtmfTriggered ? 100 : this.minSpeechMs;
    const minRatioRequired = isDtmfTriggered ? 0.05 : 0.12;

    if (speechMs < minSpeechRequired || speechRatio < minRatioRequired) {
      console.log('[AUDIO-DEBUG] Utterance REJECTED: speechMs=' + Math.round(speechMs) + ' < ' + minSpeechRequired + ' OR speechRatio=' + speechRatio.toFixed(2) + ' < ' + minRatioRequired);
      this.emit('rejected');
      return false;
    }
    console.log('[AUDIO-DEBUG] Utterance ACCEPTED, emitting event');
    this.letzteAeusserung = { ...stand, at: Date.now(), reason };
    this.emit('utterance', { callUuid: this.callUuid, audio, durationMs, speechMs, reason });
    return true;
  }

  /**
   * Force immediate finalization of current utterance (e.g., when # is pressed)
   * Returns true if an utterance was finalized, false if there was nothing to finalize
   */
  forceFinalize() {
    console.log('[AUDIO-DEBUG] forceFinalize called for ' + this.callUuid + ', inSpeech=' + this._inSpeech + ', bytes=' + this._utteranceBytes);

    if (!this._inSpeech || this._utteranceBytes === 0) {
      console.log('[AUDIO-DEBUG] forceFinalize: No speech to finalize');
      return false;
    }

    return this._finalizeUtterance('dtmf_trigger');
  }

  /** Maße der laufenden Äußerung, ohne Inhalt (fürs Raute-Protokoll) */
  sprechstand() {
    return {
      dauerMs: Math.round(this._chunkDurationMs(this._utteranceBytes)),
      spracheMs: Math.round(this._chunkDurationMs(this._speechBytes)),
      pauseMs: Math.round(this._silenceMs),
      grundgeraeusch: Math.round(this._noiseFloor().rms)
    };
  }

  /**
   * Spricht er noch? Grenze in der (geometrischen) Mitte zwischen Raumgeräusch und seiner eigenen Lautstärke statt
   * fester Schwelle (Julian 27.12.). Gilt nur fürs Satzende; Beginn und Dazwischensprechen behalten VAD_* und BARGE_*.
   */
  _sprichtNoch(stats) {
    const u = this._uttStats;
    if (u.lautBei === undefined || u.rms.length >= u.lautBei + 10) {
      u.lautBei = u.rms.length;
      u.laut = u.rms.slice().sort((a, b) => a - b)[Math.floor(u.rms.length / 2)];
    }
    return stats.rms > Math.sqrt(Math.max(LEISE_RMS, this._noiseFloor().rms) * u.laut);
  }

  _isSpeech(buf, stats) {
    if (!stats) stats = this._trackNoise(buf);

    const floor = this._noiseFloor();
    const rmsMin = this.bargeMode ? BARGE_RMS_MIN : (this.vadRmsMin || VAD_RMS_MIN);
    const peakMin = this.bargeMode ? BARGE_PEAK_MIN : (this.vadPeakMin || VAD_PEAK_MIN);
    const rmsThreshold = Math.max(rmsMin, floor.rms * VAD_RMS_FACTOR);
    const maxThreshold = Math.max(peakMin, floor.max * VAD_PEAK_FACTOR);

    const looksSilent = stats.nearZeroRatio > 0.94 && stats.rms < rmsThreshold;
    if (looksSilent) return false;
    return stats.maxAbs >= maxThreshold && stats.rms >= rmsThreshold;
  }

  _onMessage(data) {
    this._messageCount++;

    if (typeof data === 'string') {
      console.log('[AUDIO-DEBUG] Received STRING message #' + this._messageCount + ': ' + data.substring(0, 200));
      try {
        const meta = JSON.parse(data);
        this.emit('metadata', meta);
        if (meta && meta.sampleRate && Number.isFinite(Number(meta.sampleRate))) {
          this.sampleRate = Number(meta.sampleRate);
          this._preRollMaxBytes = Math.floor((this.sampleRate * 0.2) * 2);
          console.log('[AUDIO-DEBUG] Updated sampleRate to ' + this.sampleRate);
        }
      } catch {
        this.emit('metadata', data);
      }
      return;
    }

    if (!Buffer.isBuffer(data)) {
      console.log('[AUDIO-DEBUG] Received non-buffer, non-string message type: ' + typeof data);
      return;
    }

    this._binaryCount++;

    // Log periodically (every 50 chunks or every 5 seconds)
    const now = Date.now();
    if (DEBUG && (this._binaryCount % 50 === 1 || now - this._lastLogTime > 5000)) {
      const stats = pcmStats(data);
      console.log('[AUDIO-DEBUG] Binary chunk #' + this._binaryCount + ': ' + data.length + ' bytes, RMS=' + Math.round(stats.rms) + ', max=' + stats.maxAbs + ', nearZero=' + (stats.nearZeroRatio*100).toFixed(1) + '%, captureEnabled=' + this.captureEnabled);
      this._lastLogTime = now;
    }

    if (data.length < 2) return;
    const chunkStats = this._trackNoise(data); // also while not capturing

    if (!this.captureEnabled) {
      return;
    }

    const isSpeech = this._isSpeech(data, chunkStats);
    const chunkMs = this._chunkDurationMs(data.length);

    // Log speech detection periodically
    if (DEBUG && this._binaryCount % 50 === 1) {
      const stats = pcmStats(data);
      const floor = this._noiseFloor();
      console.log('[AUDIO-DEBUG] VAD: isSpeech=' + isSpeech + ', inSpeech=' + this._inSpeech + ', silenceMs=' + Math.round(this._silenceMs) + ', RMS=' + Math.round(stats.rms) + ', max=' + stats.maxAbs + ', floorRMS=' + Math.round(floor.rms) + ', floorMax=' + floor.max);
    }

    if (!this._inSpeech) {
      this._rememberPreRoll(data);
      // Erst nach VAD_START_CHUNKS Sprach-Stücken in Folge beginnen (einzelne Musik-/Knack-Spitzen zählen nicht);
      // der Anfang steckt im Pre-Roll und geht nicht verloren
      this._startRun = isSpeech ? (this._startRun || 0) + 1 : 0;
      if (this._startRun < VAD_START_CHUNKS) return;
      this._startRun = 0;
      this._startUtteranceWithPreRoll();
      this._speechBytes += data.length * VAD_START_CHUNKS;   // die Start-Stücke (im Pre-Roll) waren Sprache
      this._uttStats = { rms: [chunkStats.rms], peak: chunkStats.maxAbs };
      return;
    }

    this._appendUtterance(data, isSpeech);
    if (isSpeech && this._uttStats) {
      this._uttStats.rms.push(chunkStats.rms);
      if (chunkStats.maxAbs > this._uttStats.peak) this._uttStats.peak = chunkStats.maxAbs;
    }

    // Einzelne Knackser/Spitzen (ein 20-ms-Stück) setzen die Pause nicht zurück – erst
    // SPEECH_RESET_CHUNKS Stücke Sprache in Folge. Sonst endet die Eingabe auf rauschigen
    // Leitungen viel zu spät.
    const spricht = this.bargeMode || !this._uttStats ? isSpeech : this._sprichtNoch(chunkStats);
    this._speechRun = spricht ? (this._speechRun || 0) + 1 : 0;
    if (spricht && (this._speechRun >= SPEECH_RESET_CHUNKS || this._silenceMs < 200)) this._silenceMs = 0;
    else if (!spricht) this._silenceMs += chunkMs;

    const utteranceMs = this._chunkDurationMs(this._utteranceBytes);
    if (utteranceMs >= this.maxUtteranceMs) return this._finalizeUtterance('max_utterance');
    if (this._silenceMs >= this.endSilenceMs) return this._finalizeUtterance('end_silence');
  }

  /**
   * @param {number} [opts.noSpeechMs] - reject with err.code='NO_SPEECH' if the
   *   caller has not started speaking within this time (speaking cancels it)
   * @param {number} [opts.rejectedMs] - dasselbe, wenn nach einer verworfenen Äußerung so lange nichts mehr kommt
   */
  waitForUtterance({ timeoutMs = 30000, noSpeechMs = 0, rejectedMs = 0 } = {}) {
    console.log('[AUDIO-DEBUG] waitForUtterance called, timeoutMs=' + timeoutMs + ', captureEnabled=' + this.captureEnabled);
    return new Promise((resolve, reject) => {
      const onUtterance = (u) => {
        cleanup();
        console.log('[AUDIO-DEBUG] waitForUtterance resolved with ' + u.audio.length + ' bytes');
        resolve(u);
      };
      const onClose = () => {
        cleanup();
        reject(new Error('AudioForkSession closed for call ' + this.callUuid));
      };
      const onError = (err) => {
        cleanup();
        reject(err);
      };

      const timer = setTimeout(() => {
        cleanup();
        console.log('[AUDIO-DEBUG] waitForUtterance TIMEOUT after ' + timeoutMs + 'ms. Binary chunks received: ' + this._binaryCount);
        reject(new Error('Timed out waiting for utterance (' + timeoutMs + 'ms) for call ' + this.callUuid));
      }, timeoutMs);

      let noSpeechTimer = null;
      const onSpeechStart = () => {
        if (noSpeechTimer) clearTimeout(noSpeechTimer);
        noSpeechTimer = null;
      };
      const warteAufSprache = (ms) => {
        onSpeechStart();
        if (!(ms > 0)) return;
        noSpeechTimer = setTimeout(() => {
          cleanup();
          const err = new Error('No speech within ' + ms + 'ms for call ' + this.callUuid);
          err.code = 'NO_SPEECH';
          reject(err);
        }, ms);
      };
      const onRejected = () => warteAufSprache(noSpeechMs || rejectedMs);
      if (!this._inSpeech) warteAufSprache(noSpeechMs);

      const cleanup = () => {
        clearTimeout(timer);
        if (noSpeechTimer) clearTimeout(noSpeechTimer);
        this.off('speechStart', onSpeechStart);
        this.off('rejected', onRejected);
        this.off('utterance', onUtterance);
        this.off('close', onClose);
        this.off('error', onError);
        this.off('cancel', onError);
      };

      this.on('cancel', onError);   // Tasten statt Sprache (Helligkeit)
      this.on('speechStart', onSpeechStart);
      this.on('rejected', onRejected);
      this.on('utterance', onUtterance);
      this.on('close', onClose);
      this.on('error', onError);
    });
  }
}

class AudioForkServer extends EventEmitter {
  constructor({ port = 3001, host = '0.0.0.0' } = {}) {
    super();
    this.port = port;
    this.host = host;
    this.wss = null;
    this._pending = [];
    this._sessions = new Map();
  }

  start() {
    if (this.wss) return;
    this.wss = new WebSocket.Server({ port: this.port, host: this.host });

    this.wss.on('connection', (ws, req) => {
      const url = (req && req.url) || '/';
      console.log('[AUDIO-DEBUG] WebSocket connection received, URL: ' + url);

      const path = url.split('?')[0] || '/';
      const candidate = decodeURIComponent(path).replace(/^\/+/, '').trim();

      const callUuidFromUrl = candidate.length ? candidate.split('/')[0] : '';
      const callUuid = callUuidFromUrl || null;

      console.log('[AUDIO-DEBUG] Extracted callUuid from URL: ' + callUuid);

      if (callUuid) {
        const idx = this._pending.findIndex((p) => p.callUuid === callUuid);
        const pending = idx >= 0 ? this._pending.splice(idx, 1)[0] : null;
        if (pending) {
          clearTimeout(pending.timeout);
          console.log('[AUDIO-DEBUG] Found pending expectation for ' + callUuid);
        } else {
          console.log('[AUDIO-DEBUG] No pending expectation for ' + callUuid + ', creating session anyway');
        }

        const session = new AudioForkSession({ ws, callUuid });
        this._sessions.set(callUuid, session);
        session.on('close', () => this._sessions.delete(callUuid));
        session.on('error', () => this._sessions.delete(callUuid));

        this.emit('session', session);
        if (pending) pending.resolve(session);
        return;
      }

      const pending = this._pending.shift();
      if (!pending) {
        console.log('[AUDIO-DEBUG] No pending session and no callUuid in URL, closing connection');
        ws.close(1011, 'No pending audio session');
        return;
      }

      clearTimeout(pending.timeout);
      const session = new AudioForkSession({ ws, callUuid: pending.callUuid });
      this._sessions.set(pending.callUuid, session);
      session.on('close', () => this._sessions.delete(pending.callUuid));
      session.on('error', () => this._sessions.delete(pending.callUuid));

      this.emit('session', session);
      pending.resolve(session);
    });

    this.wss.on('listening', () => {
      console.log('[AUDIO-DEBUG] WebSocket server listening on ' + this.host + ':' + this.port);
      this.emit('listening', { host: this.host, port: this.port });
    });
    this.wss.on('error', (err) => this.emit('error', err));
  }

  stop() {
    if (!this.wss) return;
    this.wss.close();
    this.wss = null;
    this._pending = [];
    this._sessions.clear();
  }

  /**
   * Cancel a pending session expectation (call this when a call ends before session connects)
   */
  cancelExpectation(callUuid) {
    const idx = this._pending.findIndex((p) => p.callUuid === callUuid);
    if (idx >= 0) {
      const pending = this._pending.splice(idx, 1)[0];
      clearTimeout(pending.timeout);
      console.log('[AUDIO-DEBUG] Cancelled pending expectation for ' + callUuid);
      return true;
    }
    return false;
  }

  expectSession(callUuid, { timeoutMs = 5000 } = {}) {
    console.log('[AUDIO-DEBUG] expectSession called for ' + callUuid + ', timeoutMs=' + timeoutMs);
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        const idx = this._pending.findIndex((p) => p.callUuid === callUuid);
        if (idx >= 0) this._pending.splice(idx, 1);
        console.log('[AUDIO-DEBUG] expectSession TIMEOUT for ' + callUuid + ' (this is handled, not a crash)');
        reject(new Error('Timed out waiting for WebSocket audio session (' + timeoutMs + 'ms) for call ' + callUuid));
      }, timeoutMs);

      this._pending.push({ callUuid, resolve, reject, timeout });
    });
  }

  getSession(callUuid) {
    return this._sessions.get(callUuid);
  }
}

// Add global unhandled rejection handler to prevent crashes
// This is a safety net - the actual fix is proper cleanup in conversation-loop.js
process.on('unhandledRejection', (reason, promise) => {
  console.log('[AUDIO-DEBUG] Unhandled Rejection (caught, not crashing):', reason);
});

module.exports = { AudioForkServer, AudioForkSession };
