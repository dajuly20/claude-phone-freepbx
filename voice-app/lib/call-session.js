/**
 * Call Session
 * Building blocks for inbound call flows: say, listen, ask Claude, transfer.
 * Extension handlers (extension-handlers.js) compose these per extension type.
 */

const { setTimeout: sleep } = require('node:timers/promises');

// Audio cue URLs
const READY_BEEP_URL = 'http://127.0.0.1:3000/static/ready-beep.wav';
const GOTIT_BEEP_URL = 'http://127.0.0.1:3000/static/gotit-beep.wav';
// Wartemusik beim Nachdenken: „Wasser oder Wodka“ von der Anlage (nur LAN), sonst die eingebaute
const HOLD_MUSIC_URL = process.env.HOLD_MUSIC_URL || 'http://127.0.0.1:3000/static/hold-music.mp3';

// Default voice ID (Morpheus)
const DEFAULT_VOICE_ID = 'JAgnJveGGUh4qy4kh6dF';

// Claude Code-style thinking phrases
const THINKING_PHRASES = [
  // Nur Notnagel für Nebenstellen ohne eigene Liste – jede Figur hat eigene Sprüche (stimmen/text-varianten.md, 23.12.)
  "Einen Moment bitte.",
  "Ich schaue kurz nach.",
];

const TRANSFER_NOTIFY_MS = 8000;
// Laufende Anrufe (für sanfte Neustarts: GET /api/active-calls)
const ACTIVE_CALLS = new Set();
// Antwort bleibt aus: nach so vielen ms Wartemusik eine kurze Zwischenansage (Julian 14.12.: ~20 s)
const WAIT_NOTICE_MS = Number(process.env.WAIT_NOTICE_MS) || 20000;
// Bei langen Aufträgen (701 bis 10 min) nicht alle 20 s reden: 20 s, dann nach weiteren 40 s, danach alle 3 min
const WAIT_NOTICE_LATER_MS = [40000, 180000];
function waitNoticeDelay(n) { return n === 0 ? WAIT_NOTICE_MS : WAIT_NOTICE_LATER_MS[Math.min(n - 1, WAIT_NOTICE_LATER_MS.length - 1)]; }
const WAIT_NOTICE_TEXTS = ['Ich bin noch dran, das dauert einen Moment.', 'Immer noch dabei – gleich habe ich es.',
  'Dauert leider etwas länger. Bleib bitte dran.'];
// Satzende: so lange Stille, bis eine Äußerung als fertig gilt. Am Rechner (host) länger – Julian denkt beim Diktieren nach
const HOST_END_SILENCE_MS = Number(process.env.HOST_END_SILENCE_MS) || 2000;
const THINKING_MAX_MS = Number(process.env.THINKING_MAX_MS) || 6000;   // Denk-Satz höchstens so lang

// Every agent may schedule callbacks: one line per callback in its answer.
const CALLBACK_RE = /⏰\s*RÜCKRUF:\s*(\{[^\n]*\})/g;
const CALLBACK_HINT = '[RÜCKRUF] Du kannst Rückrufe anlegen – an den Anrufer oder an jede andere Nummer ' +
  '(Nebenstelle, Wählnummer oder extern mit 0…/+49…). Dafür zusätzlich zur VOICE_RESPONSE je Rückruf eine Zeile: ' +
  '⏰ RÜCKRUF: {"an":"<nummer, leer = Anrufer>","in_minuten":10,"ansage":"<was beim Anruf gesagt wird>"} ' +
  '– statt in_minuten auch "um":"19:30" (deutsche Zeit) oder "wenn":{"entity":"vacuum.stroborobo",' +
  '"werte":"cleaning","attribut":"status"} (ruft an, sobald Home Assistant in den Wert wechselt). ' +
  'Sag dem Anrufer kurz, wann wer angerufen wird.';

// Aufgelegt direkt nach dem Satz: Auftrag trotzdem ausführen, Rückfrage per Rückruf
const AFTER_HANGUP_HINT = '[AUFGELEGT] Der Anrufer hat direkt nach diesem Satz aufgelegt und hört dich nicht mehr. ' +
  'Führe seinen Auftrag trotzdem vollständig aus (Werkzeuge wie sonst). Kein TRANSFER, keine KONFERENZ. ' +
  'Timer und Wecken legst du jetzt als ⏰ RÜCKRUF an den Anrufer an (in_minuten oder um). ' +
  'Fehlt eine Angabe oder brauchst du eine Rückfrage, ruf ihn zurück: ⏰ RÜCKRUF: {"an":"","in_minuten":1,' +
  '"ansage":"<kurz: worum es geht und deine Frage>","gespraech":true,"kontext":"<was er wollte, was fehlt>"}. ' +
  'Sonst keinen Rückruf.';
const AFTER_HANGUP_QUESTION = '[AUFGELEGT] Der Anrufer hat aufgelegt, bevor er deine letzte Antwort gehört hat. ' +
  'War darin eine Rückfrage, ruf ihn zurück: ⏰ RÜCKRUF: {"an":"","in_minuten":1,"ansage":"<deine Frage>",' +
  '"gespraech":true,"kontext":"<was er wollte, was fehlt>"}. Sonst schreib nur VOICE_RESPONSE: ok.';
const HAS_CALLBACK_RE = /⏰\s*RÜCKRUF:/;

// Aufgelegt, während die Antwort noch aussteht (Denkphase/Wartemusik): die voice-app ruft selbst mit der Antwort
// zurück (Julian 22.12.) – nur 700, 701, 703, nur an interne Nebenstellen, nie Gäste (704) / Anrufe von außen.
const AUTO_CALLBACK_EXTS = ['700', '701', '703'];
const AFTER_HANGUP_ANSWER = '[AUFGELEGT] Der Anrufer hat aufgelegt, während du nachgedacht hast. Führe seinen Auftrag ' +
  'vollständig aus und antworte wie sonst – die Anlage ruft ihn gleich zurück und liest ihm deine Antwort vor. ' +
  'Kein TRANSFER, keine KONFERENZ, kein eigener RÜCKRUF für diese Antwort.';
const HANGUP_HINT_TEXT = 'Du kannst auch auflegen, dann ruf ich dich zurück.';

/** Darf die voice-app nach dem Auflegen selbst zurückrufen? */
function autoCallbackAllowed(device, pbxCaller, callerId) {
  if (!device || device.type === 'guest' || device.auto_callback === false || device.after_hangup === false) return false;
  if (!AUTO_CALLBACK_EXTS.includes(String(device.extension)) && device.auto_callback !== true) return false;
  const p = pbxCaller || {};
  if (p.extern) return false;                                  // von außen (auch mit PIN): nicht automatisch
  const ext = String(p.ext || callerId || '');
  return /^\d{3,4}$/.test(ext);                               // nur interne Nebenstellen (keine stg…, keine Amtsnummern)
}

// Barge-in: spricht der Anrufer in eine Ansage hinein, verstummt der Agent und hört zu
const BARGE_IN = !/^(0|false|no|aus)$/i.test(process.env.BARGE_IN || '');
const BARGE_IN_SPEECH_MS = Number(process.env.BARGE_IN_SPEECH_MS) || 1000;   // 23.12.: 700 → 1000
// Je Unterbrechung eine Zeile (ohne Gesprächsinhalt) auf dem Volume – zum Einstellen nach Messwerten
const BARGE_LOG = process.env.BARGE_LOG_FILE || '/app/data/barge-in.jsonl';
function logBarge(rec) {
  try { require('fs').appendFileSync(BARGE_LOG, JSON.stringify(rec) + '\n'); } catch (e) { /* Volume fehlt: nur Konsole */ }
}   // so viel Sprache, bevor abgebrochen wird
// Raute = „ich bin fertig“ (Julian 27.12.). Jede zeigt, dass das Satzende nicht von selbst erkannt wurde – nie Text oder Ton
const RAUTE_LOG = process.env.RAUTE_LOG_FILE || '/app/data/raute.jsonl';
const RAUTE_SPRACHE_MS = 300;          // weniger ist kein Sprechen: Raute bleibt Bug/Wunsch
const RAUTE_IN_ANSAGE_MS = 600;        // während der Agent redet, wie auf der Anlage
const RAUTE_DANACH_MS = 1500;          // so kurz nach dem Satzende gehört sie noch zum Satz
// Begrüßung: erst nach längerem Sprechen abbrechen (Knacken, Echo der eigenen Ansage)
const BARGE_IN_REPEAT_MS = Number(process.env.BARGE_IN_REPEAT_MS) || 1500;   // Wiederholung nach Fehl-Abbruch
const BARGE_IN_GREETING_MS = Number(process.env.BARGE_IN_GREETING_MS) || 1200;
// Sprache in den ersten ms einer Ansage zählt nicht (Leitungsknacken, Echo beim Anlaufen)
// Nach einem gesprochenen Lichtbefehl (Julian 24.12.): so lange auf zwei Ziffern warten, sonst auflegen
const HELLIGKEIT_MS = 4000;
const NACHFRAGE_MS = 5000;   // Äußerung verworfen (zu kurz) und dann still: nachfragen statt 30 s warten (29.12.)
const helligkeitsAuftrag = (z) => 'Der Anrufer hat Tasten gedrückt: Stell genau das eben geschaltete Licht ' +
  (z === '00' ? 'aus.' : 'auf ' + (z === '99' ? 100 : Number(z)) + ' Prozent.');

// Stille vor dem allerersten Ton (Julian 24.12.: „Man hört den Anfang eigentlich nie“). Abgespielt statt nur gewartet, damit
// der Tonweg schon steht. Kurz, wenn der Anrufer in diesem Anruf schon etwas von der Anlage gehört hat.
const pauseMs = (name, standard) => { const n = parseInt(process.env[name], 10); return n >= 0 ? Math.min(n, 5000) : standard; };
async function tonPause(endpoint, kurz = false) {
  const ms = kurz ? pauseMs('TON_PAUSE_KURZ_MS', 300) : pauseMs('TON_PAUSE_MS', 1000);
  if (!ms) return;
  try { await endpoint.play('silence_stream://' + ms); } catch (e) { log('TON-PAUSE failed, continuing: ' + e.message); }
}

const BARGE_IN_GRACE_MS = process.env.BARGE_IN_GRACE_MS !== undefined ? Number(process.env.BARGE_IN_GRACE_MS) : 800;

/**
 * Create the callbacks an agent asked for (⏰ RÜCKRUF lines).
 * @returns {{ok: number, failed: string[]}}
 */
// Aufgelegt, aber das Modell will zum Timer (83…) oder Weckruf (84…) verbinden: als Rückruf anlegen, sonst klingelt nichts
function weckerAlsRueckruf(response, callerId) {
  const m = String(response || '').match(/🔀\s*TRANSFER:\s*8([34])(\d{1,4})\b/);
  if (!m || m[2] === '0' || HAS_CALLBACK_RE.test(response) || !/^[4-6]\d\d$/.test(String(callerId))) return response;
  const [, art, wert] = m;
  const um = (wert.length > 2 ? wert.slice(0, -2) : wert).padStart(2, '0') + ':' + (wert.length > 2 ? wert.slice(-2) : '00');
  return response + '\n⏰ RÜCKRUF: ' + JSON.stringify(art === '3'
    ? { an: '', in_minuten: Number(wert), ansage: 'Dein Timer ist abgelaufen.' }
    : { an: '', um, ansage: 'Dein Weckruf. Es ist ' + um + ' Uhr.' });
}

function scheduleCallbacks(response, { callerId, device, nurIntern } = {}) {
  const callbackWatch = require('./callback-watch');
  const result = { ok: 0, failed: [] };
  for (const m of String(response || '').matchAll(CALLBACK_RE)) {
    try {
      const j = JSON.parse(m[1]);
      const wenn = j.wenn || {};
      if (nurIntern && !/^[2-9]\d{1,3}$/.test(String(j.an || callerId))) throw new Error('nur interne Nummern');
      const w = callbackWatch.add({
        to: j.an || callerId, message: j.ansage, device: device,
        minutes: j.in_minuten, at: j.um, conversation: j.gespraech === true, context: j.kontext,
        entity: wenn.entity, values: wenn.werte, attribute: wenn.attribut, hours: wenn.stunden
      });
      log('CALLBACK scheduled ' + w.id + ' for ' + w.to);
      result.ok++;
    } catch (err) {
      log('CALLBACK rejected (' + err.message + '): ' + m[1]);
      result.failed.push(err.message);
    }
  }
  return result;
}

/**
 * Wait for the final status of a REFER (NOTIFY with message/sipfrag).
 * Resolves {code, reason}; dialog ending counts as success (PBX took the
 * caller); null if nothing final arrives in time.
 */
function waitForReferOutcome(dialog, timeoutMs) {
  let done = false;
  let finish;
  const promise = new Promise((resolve) => {
    const onNotify = (req, res) => {
      try { res.send(200); } catch (e) {}
      const m = /SIP\/2\.0\s+(\d{3})\s*([^\r\n]*)/.exec(String(req.body || ''));
      if (m && Number(m[1]) >= 200) finish({ code: Number(m[1]), reason: m[2].trim() });
    };
    const onDestroy = () => finish({ code: 200, reason: 'dialog ended' });
    const timer = setTimeout(() => finish(null), timeoutMs);
    finish = (r) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      dialog.off('notify', onNotify);
      dialog.off('destroy', onDestroy);
      resolve(r);
    };
    dialog.on('notify', onNotify);
    dialog.on('destroy', onDestroy);
  });
  return { promise, cancel: () => finish(null) };
}

function log(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

/** Zufällig aus der Liste, aber nie derselbe wie zuletzt (Julian 23.12.) */
function pickNoRepeat(list, last) {
  const pool = list.length > 1 ? list.filter(x => x !== last) : list;
  return pool[Math.floor(Math.random() * pool.length)];
}

function getRandomThinkingPhrase(phrases, last) {
  return pickNoRepeat(phrases && phrases.length ? phrases : THINKING_PHRASES, last);
}

function isGoodbye(transcript) {
  const lower = transcript.toLowerCase().trim();
  const goodbyePhrases = ['goodbye', 'good bye', 'bye', 'hang up', 'end call', "that's all", 'thats all', 'tschüss', 'auf wiederhören', 'auf wiedersehen', 'das wars', "das war's"];
  return goodbyePhrases.some(function(phrase) {
    return lower === phrase || lower.includes(' ' + phrase) ||
           lower.startsWith(phrase + ' ') || lower.endsWith(' ' + phrase);
  });
}

/**
 * Simple yes/no detection for confirmations (e.g. "Rechner starten?")
 * @returns {boolean|null} true = yes, false = no, null = unclear
 */
function parseYesNo(transcript) {
  const lower = transcript.toLowerCase();
  if (/\b(nein|nee|nö|lieber nicht|nicht|no)\b/.test(lower)) return false;
  if (/\b(ja|jo|jep|gerne|bitte|klar|okay|ok|mach|starte?n?|yes|sicher)\b/.test(lower)) return true;
  return null;
}

/**
 * Extract voice-friendly line from Claude's response
 * Priority: VOICE_RESPONSE > CUSTOM COMPLETED > COMPLETED > first sentence
 */
function extractVoiceLine(response, maxWords = 60) {
  // Priority 1: VOICE_RESPONSE (new format)
  var voiceMatch = response.match(/🗣️\s*VOICE_RESPONSE:\s*([^\n]+)/im);
  if (voiceMatch) {
    var text = voiceMatch[1].trim().replace(/\*+/g, '').replace(/\[.*?\]/g, '').trim();
    if (text && text.split(/\s+/).length <= maxWords) {
      return text;
    }
  }

  // Priority 2: CUSTOM COMPLETED
  var customMatch = response.match(/🗣️\s*CUSTOM\s+COMPLETED:\s*(.+?)(?:\n|$)/im);
  if (customMatch) {
    text = customMatch[1].trim().replace(/\*+/g, '').replace(/\[.*?\]/g, '').trim();
    if (text && text.split(/\s+/).length <= 50) {
      return text;
    }
  }

  // Priority 3: COMPLETED
  var completedMatch = response.match(/🎯\s*COMPLETED:\s*(.+?)(?:\n|$)/im);
  if (completedMatch) {
    return completedMatch[1].trim().replace(/\*+/g, '').replace(/\[.*?\]/g, '').trim();
  }

  // Priority 4: First sentence
  var firstSentence = response.split(/[.!?]/)[0];
  if (firstSentence && firstSentence.length < 500) {
    return firstSentence.trim();
  }

  return response.substring(0, 500).trim();
}

const RESUME_BACK_MS = 1500;   // nach Fehl-Abbruch so viel vor der Abbruchstelle wieder einsetzen

/**
 * Wo nach einem Fehl-Abbruch weitersprechen? Aus dem FreeSWITCH-Ergebnis (Position in Samples + gespielte ms)
 * die Rate ableiten und RESUME_BACK_MS zurückgehen. 0 = von vorn (kaum gespielt), -1 = unbekannt.
 */
function resumeOffset(intr) {
  const r = intr && intr.result;
  const pos = r && Number(r.playbackLastOffsetPos);
  const ms = r && Number(r.playbackMilliseconds);
  if (!pos || !ms || pos <= 0 || ms <= 0) return -1;
  const start = intr.startOffset || 0;
  const perMs = (pos - start) / ms;
  if (!(perMs > 0)) return -1;
  const back = Math.round(pos - perMs * RESUME_BACK_MS);
  if (start > 0) return Math.max(start, back);     // schon einmal fortgesetzt: nie vor den letzten Einstieg
  return back > perMs * 500 ? back : 0;
}

const NULL_FILLERS = new Set('bitte die ich will möchte gerne gern ja also mal einfach äh ähm drücke wähle'.split(' '));
/** true, wenn die Äußerung nur „Null“ ist (Füllwörter erlaubt) – „null Grad“, „null Bock“ usw. nicht */
function isBareNull(transcript) {
  const words = String(transcript || '').toLowerCase().replace(/[^a-zäöüß0-9 ]+/g, ' ').split(/\s+/)
    .filter(w => w && !NULL_FILLERS.has(w));
  return words.length === 1 && (words[0] === 'null' || words[0] === '0');
}

class CallSession {
  constructor({ endpoint, dialog, callUuid, callerId, pbxCaller, options, device }) {
    this.endpoint = endpoint;
    this.dialog = dialog;
    this.callUuid = callUuid;
    this.callerId = callerId || null;
    this.pbxCaller = pbxCaller || null; // X-PBX-Caller-* headers (see sip-handler)
    this.options = options;
    this.device = device;
    this.voiceId = (device && device.voiceId) || DEFAULT_VOICE_ID;
    this.active = true;
    this.audio = null;
    this.forkRunning = false;
    this.usedApis = new Set();
    this.handedOff = false; // set while/after a transfer: stop talking, end the loop

    ACTIVE_CALLS.add(this);
    dialog.on('destroy', () => { this.active = false; ACTIVE_CALLS.delete(this); });
  }

  /** KI-Empfang: Fremde haben keiner Mitschrift zugestimmt, also auch nicht ins Log */
  diskret() { return !!this.device && this.device.type === 'empfang'; }
  furLog(text) { return this.diskret() ? '(' + String(text || '').length + ' Zeichen)' : text; }

  /** KI-Empfang ohne Signaltöne vor und nach dem Sprechen (Julian, 30.12.) */
  toene() { return !this.device || this.device.type !== 'empfang'; }

  /** Stille bis Satzende für dieses Gerät (end_silence_ms; Rechner länger) */
  endSilenceMs(fallback) {
    const d = this.device || {};
    return d.end_silence_ms || (d.type === 'host' ? HOST_END_SILENCE_MS : fallback);
  }

  /** Start audio fork (needed before listen()) */
  async startListening() {
    if (this.audio) return;
    const { audioForkServer, wsPort } = this.options;
    const wsUrl = 'ws://127.0.0.1:' + wsPort + '/' + encodeURIComponent(this.callUuid);
    const sessionPromise = audioForkServer.expectSession(this.callUuid, { timeoutMs: 10000 });

    await this.endpoint.forkAudioStart({ wsUrl: wsUrl, mixType: 'mono', sampling: '16k' });
    this.forkRunning = true;
    this.audio = await sessionPromise;
    this.audio._baseEndSilenceMs = this.audio.endSilenceMs;
    // Je Nebenstelle eigene Sprach-Schwelle (z. B. Gänsehaut: geflüsterte Stichwörter, 23.12.)
    const d = this.device || {};
    if (d.vad_rms_min) this.audio.vadRmsMin = Number(d.vad_rms_min);
    if (d.vad_peak_min) this.audio.vadPeakMin = Number(d.vad_peak_min);
    log('AUDIO Fork connected');
  }

  /**
   * DTMF from the caller (RFC 2833 / SIP INFO via FreeSWITCH).
   * @param {Function} handler - (digit) => void
   */
  enableDtmf(handler) {
    this.endpoint.on('dtmf', (evt) => {
      const digit = evt && (evt.dtmf || evt.digit);
      log('DTMF ' + this.callUuid + ': ' + digit);
      if (digit) handler(String(digit));
    });
  }

  /** Ziffer für die Helligkeit annehmen; false = kein Helligkeitsfenster offen, Taste normal behandeln */
  taste(digit) {
    if (typeof this.ziffern !== 'string' || !/^\d$/.test(digit)) return false;
    this.ziffern += digit;
    if (this.ziffern.length === 2 && this.audio) {
      this.audio.emit('cancel', Object.assign(new Error('Tasten ' + this.ziffern), { code: 'NO_SPEECH' }));
    }
    return true;
  }

  /**
   * Taste Raute: true = gehört zum Sprechen (Satz sofort abschließen, oder er war gerade eben zu Ende),
   * false = nichts gesprochen, die Taste behält ihre Bedeutung (Bug/Wunsch).
   */
  rauteFertig() {
    const jetzt = Date.now();
    // Nach der Übergabe Fräulein → Claudia hören zwei Tasten-Handler dieselbe Raute
    if (this._raute && jetzt - this._raute.at < 300) return this._raute.ok;
    const ok = this._rauteAuswerten(jetzt);
    this._raute = { at: jetzt, ok };
    return ok;
  }

  _rauteAuswerten(jetzt) {
    const audio = this.audio;
    if (!audio) return false;
    const inAnsage = audio.bargeMode && !this.bargedIn;
    if (audio.captureEnabled && audio._inSpeech) {
      const stand = audio.sprechstand();
      if (stand.spracheMs < (inAnsage ? RAUTE_IN_ANSAGE_MS : RAUTE_SPRACHE_MS)) return false;
      if (inAnsage) this._ansageAbbrechen();
      if (!audio.forceFinalize()) return false;
      this._rauteProtokoll('im_satz', stand);
      return true;
    }
    const letzte = audio.letzteAeusserung;
    if (inAnsage || !letzte || jetzt - letzte.at > RAUTE_DANACH_MS) return false;
    if (letzte.reason !== 'dtmf_trigger') this._rauteProtokoll('kurz_danach', letzte);
    return true;
  }

  _rauteProtokoll(art, { dauerMs, spracheMs, pauseMs, grundgeraeusch }) {
    const rec = { ts: new Date().toISOString(), ext: (this.device && this.device.extension) || '',
      nebenstelle: /^(\d{3,4}|stg.*)$/.test(this.callerId || '') ? this.callerId : 'extern',   // keine Rufnummern
      art, dauerMs, spracheMs, pauseMs, grundgeraeusch };
    log('RAUTE fertig ' + JSON.stringify(rec));
    try { require('fs').appendFileSync(RAUTE_LOG, JSON.stringify(rec) + '\n'); } catch (e) { /* Volume fehlt: nur Konsole */ }
  }

  /** Stop whatever is being played right now */
  async breakPlayback() {
    this._abgebrochen = true;
    try { await this.endpoint.api('uuid_break', this.endpoint.uuid + ' all'); } catch (e) {}
  }

  /** @returns {Promise<object|undefined>} FreeSWITCH-Ergebnis (playbackMilliseconds, playbackLastOffsetPos) */
  async play(url, seekOffset = 0) {
    if (!this.active || this.handedOff) return;
    try {
      if (!this._tonSteht) {
        this._tonSteht = true;
        const p = this.pbxCaller || {};
        this._abgebrochen = false;
        await tonPause(this.endpoint, p.sprechpause || p.ton);
        // In der Pause Taste gedrückt, losgesprochen oder aufgelegt: diesen Ton nicht mehr anfangen
        if (this._abgebrochen || this.bargedIn || !this.active || this.handedOff) return;
      }
      return await this.endpoint.play(seekOffset > 0 ? { file: url, seekOffset } : url);
    } catch (e) {
      log('PLAY failed, continuing: ' + e.message);
    }
  }

  /** Begrüßung: Rechner (host) erst nach längerem Sprechen unterbrechen; je Gerät barge_in_greeting_ms */
  greetingBargeInMs() {
    const d = this.device || {};
    return d.barge_in_greeting_ms || (d.type === 'host' ? BARGE_IN_GREETING_MS : undefined);
  }

  bargeInEnabled() {
    return BARGE_IN && !(this.device && this.device.barge_in === false) && !!(this.options && this.options.audioForkServer);
  }

  /**
   * Audio-URL für `text` in der Stimme des Anrufs. Springt dabei die Ersatzstimme ein, spielt vorher einmal
   * pro Anruf die Fräulein-Ansage „… Ersatz für die richtige Stimme von ElevenLabs“ (Julian 14.12.).
   */
  async speech(text) {
    const tts = this.options.ttsService;
    const info = {};
    const url = await tts.generateSpeech(text, this.voiceId, info);
    if (info.fallback && !this.ersatzAngesagt && this.active) {
      this.ersatzAngesagt = true;
      const hinweis = tts.ersatzHinweisUrl && tts.ersatzHinweisUrl();
      if (hinweis) {
        log('ERSATZSTIMME: Fräulein-Ansage vorab');
        await this.play(hinweis);
      } else {
        log('ERSATZSTIMME: Ansage-Datei fehlt');
      }
    }
    return url;
  }

  /**
   * Speak text. With barge-in: if the caller starts talking (≥ BARGE_IN_SPEECH_MS of speech),
   * playback stops and his utterance is kept for the next listen(). While he is talking,
   * further say() calls are skipped (this.bargedIn).
   */
  async say(text, { bargeIn = true, minSpeechMs, url: givenUrl, seekOffset = 0 } = {}) {
    if (!this.active) return;
    this.lastSaid = text;
    if (this.bargedIn) { log('SAY skipped (Anrufer spricht): "' + this.furLog(text) + '"'); return; }
    log((seekOffset ? 'SAY (weiter ab Abbruch): "' : 'SAY: "') + this.furLog(text) + '"');
    const url = givenUrl || await this.speech(text);
    if (!bargeIn || !this.bargeInEnabled() || this.handedOff) return this.play(url, seekOffset);
    try {
      await this.startListening();
    } catch (err) {
      log('BARGE-IN nicht möglich: ' + err.message);
      return this.play(url, seekOffset);
    }
    const audio = this.audio;
    audio.setCaptureEnabled(true);
    audio.bargeMode = true;   // höhere Schwelle, solange der Agent spricht
    const need = minSpeechMs || (this.device && this.device.barge_in_ms) || BARGE_IN_SPEECH_MS;
    const graceUntil = Date.now() + BARGE_IN_GRACE_MS;
    let poll = null;
    const abbrechen = () => {
      this.bargedIn = true;
      this._interrupted = { text, url };   // falls doch nichts Verständliches kam: ab hier weitersprechen
      const u = audio._uttStats || { rms: [], peak: 0 };
      const med = u.rms.length ? Math.round(u.rms.slice().sort((a, b) => a - b)[Math.floor(u.rms.length / 2)]) : 0;
      this._bargeRec = { ts: new Date().toISOString(), ext: (this.device && this.device.extension) || '',
        rms: med, spitze: u.peak, ms: Math.round(audio._chunkDurationMs(audio._speechBytes)) };
      log('BARGE-IN: Anrufer spricht – Ansage abgebrochen (RMS ' + med + ', Spitze ' + u.peak + ')');
      this.breakPlayback();
    };
    this._ansageAbbrechen = abbrechen;   // Raute in die Ansage hinein (rauteFertig)
    const onStart = () => {
      if (poll) return;
      poll = setInterval(() => {
        if (this.bargedIn) return clearInterval(poll);
        if (!audio._inSpeech) { clearInterval(poll); poll = null; return; }
        if (Date.now() < graceUntil) return;   // Anlaufen der Ansage: noch nicht abbrechen
        if (audio._chunkDurationMs(audio._speechBytes) >= need) {
          clearInterval(poll);
          abbrechen();
        }
      }, 50);
    };
    const onUtterance = (u) => { if (this.bargedIn) this._pendingUtterance = u; };
    audio.on('speechStart', onStart);
    audio.on('utterance', onUtterance);
    try {
      const res = await this.play(url, seekOffset);
      if (this.bargedIn && this._interrupted && this._interrupted.url === url) {
        this._interrupted.result = res;
        this._interrupted.startOffset = seekOffset;
      }
    } finally {
      if (poll) clearInterval(poll);
      audio.bargeMode = false;
      audio.off('speechStart', onStart);
      if (this.bargedIn) {
        this._bargeHandler = onUtterance;   // listen() übernimmt die laufende Äußerung
      } else {
        audio.off('utterance', onUtterance);
        audio.setCaptureEnabled(false);
      }
    }
  }

  /** Background hold music, stopped by stopHoldMusic() */
  startHoldMusic() {
    if (!this.active) return;
    this.endpoint.play(HOLD_MUSIC_URL).catch(function() {
      log('MUSIC: Hold music failed, continuing');
    });
  }

  async stopHoldMusic() {
    this._abgebrochen = true;
    try {
      await this.endpoint.api('uuid_break', this.endpoint.uuid + ' all');   // auch Wartendes verwerfen
    } catch (e) {}
  }

  /**
   * Wait for one utterance and transcribe it.
   * @param {number} [opts.noSpeechMs] - give up early if nobody starts speaking;
   *   then this.lastListenSilent is true
   * @returns {Promise<string|null>} transcript, or null on silence/unclear
   */
  async listen({ timeoutMs = 30000, noSpeechMs = 0, rejectedMs = 0 } = {}) {
    this.lastListenSilent = false;
    await this.startListening();
    if (this.audio._baseEndSilenceMs) this.audio.endSilenceMs = this.endSilenceMs(this.audio._baseEndSilenceMs);
    // Barge-in: der Anrufer spricht schon (in die Ansage hinein) – ohne Piep, Aufnahme läuft weiter
    const barged = !!this.bargedIn;
    this.lastListenBarged = barged;
    let utterance = this._pendingUtterance || null;
    this.bargedIn = false;
    this._pendingUtterance = null;
    if (this._bargeHandler) { this.audio.off('utterance', this._bargeHandler); this._bargeHandler = null; }
    if (!barged) {
      if (this.toene()) await this.play(READY_BEEP_URL);
      if (!this.active) return null;
      this.audio.setCaptureEnabled(true);
    }
    if (!utterance) {
      log('LISTEN Waiting for speech...' + (barged ? ' (Barge-in)' : ''));
      try {
        utterance = await this.audio.waitForUtterance({ timeoutMs, noSpeechMs, rejectedMs });
      } catch (err) {
        if (err.code === 'NO_SPEECH') this.lastListenSilent = true;
        log('LISTEN Timeout: ' + err.message);
      }
    }
    this.audio.setCaptureEnabled(false);
    if (!utterance) {
      if (this._bargeRec) { logBarge({ ...this._bargeRec, text: false }); this._bargeRec = null; }
      return null;
    }
    // Aufgelegt direkt nach dem Satz: trotzdem erkennen – converse() führt den Auftrag noch aus
    const hungUp = !this.active;
    if (hungUp) log('LISTEN Anrufer hat nach dem Satz aufgelegt – werte ihn trotzdem aus');
    else if (this.toene()) await this.play(GOTIT_BEEP_URL);
    let transcript;
    try {
      transcript = await this.options.whisperClient.transcribe(utterance.audio, {
        format: 'pcm',
        sampleRate: 16000,
        diskret: this.diskret()
      });
    } catch (err) {
      // Tell the caller instead of going silent, then end the call
      const noCredits = err.status === 429 && /quota|credit/i.test(err.code + ' ' + err.message);
      log('WHISPER failed: ' + (err.status || '') + ' ' + (err.code || '') + ' ' + err.message);
      if (hungUp) return null;
      await this.say(noCredits
        ? 'Die Spracherkennung ist gerade nicht verfügbar: Das OpenAI-Guthaben ist aufgebraucht.'
        : 'Die Spracherkennung funktioniert gerade nicht. Bitte versuch es später noch einmal.');
      throw new Error('Speech recognition unavailable: ' + err.message);
    }
    log('WHISPER: "' + this.furLog(transcript) + '"');
    const ok = transcript && transcript.trim().length >= 2;
    if (this._bargeRec) { logBarge({ ...this._bargeRec, text: !!ok }); this._bargeRec = null; }
    return ok ? transcript : null;
  }

  /** Ask a claude-api-server, with thinking phrase + hold music */
  async askClaude(apiUrl, transcript, { devicePrompt, timeout, thinkingPhrases, strict, effort, diskret, musik = true, denkNachMs = 0, waitTexts } = {}) {
    this.usedApis.add(apiUrl);

    // Anfrage sofort losschicken, Denk-Satz parallel. Der Denk-Satz läuft immer zu Ende (nicht mitten im
    // Wort abbrechen – klang „abgehackt“, Julian 14.12.); Wartemusik nur, wenn die Antwort danach noch fehlt.
    // Obergrenze THINKING_MAX_MS: ElevenLabs erzeugt für kurze Sätze manchmal 10+ s lange Clips.
    const query = this.options.claudeBridge.query(transcript, {
      callId: this.callUuid,
      caller: this.callerId,
      kennung: this.kennung,
      devicePrompt: devicePrompt,
      apiUrl: apiUrl,
      timeout: timeout,
      strict, effort, diskret
    });
    let answered = false;
    query.then(() => { answered = true; }, () => { answered = true; });

    // denkNachMs: Denk-Satz nur, wenn die Antwort bis dahin fehlt
    if (denkNachMs) await Promise.race([query.then(() => {}, () => {}), sleep(denkNachMs)]);
    if (this.active && !(denkNachMs && (answered || this.handedOff))) {
      try {
        this._lastThinking = getRandomThinkingPhrase(thinkingPhrases, this._lastThinking);
        const thinkingUrl = await this.speech(this._lastThinking);
        if (answered) throw new Error('Antwort schon da – Denk-Satz entfällt');
        const timedOut = await Promise.race([this.play(thinkingUrl).then(() => false), sleep(THINKING_MAX_MS).then(() => true)]);
        if (timedOut) await this.breakPlayback();   // überlanger Clip: abbrechen, sonst stünde die Musik dahinter an
      } catch (e) {
        log('THINKING: ' + e.message);
      }
    }
    let music = false;
    // Claudia (701): beim ersten Warten im Gespräch einmal sagen, dass man auflegen kann (Julian 22.12.)
    if (!answered && this.active && this.autoCallback && String((this.device || {}).extension) === '701' && !this._hangupHintSaid) {
      this._hangupHintSaid = true;
      await this.say((this.device && this.device.hangup_hint) || HANGUP_HINT_TEXT, { bargeIn: false });
    }
    if (musik && !answered && this.active) { this.startHoldMusic(); music = true; }
    // Bleibt die Antwort aus: alle WAIT_NOTICE_MS kurz etwas sagen statt nur Musik
    let notices = 0;
    while (!answered && this.active && !this.handedOff) {
      const done = await Promise.race([query.then(() => true, () => true), sleep(waitNoticeDelay(notices)).then(() => false)]);
      if (done || !this.active || this.handedOff) break;
      const texts = waitTexts || (this.device && this.device.wait_texts) || WAIT_NOTICE_TEXTS;
      await this.stopHoldMusic();
      ++notices;
      log('WAIT: Antwort fehlt noch – Zwischenansage ' + notices);
      // Mit Rückruf: erste Zwischenansage sagt, dass man auflegen kann (statt „Bleib bitte dran“)
      // Je Figur eigene Zwischenansagen (wait_texts), zufällig, nie dieselbe zweimal hintereinander
      this._lastWait = pickNoRepeat(texts, this._lastWait);
      const notice = notices === 1 && this.autoCallback
        ? this._lastWait + ' ' + ((this.device && this.device.hangup_hint) || HANGUP_HINT_TEXT)
        : this._lastWait;
      await this.say(notice, { bargeIn: false });
      if (musik && !answered && this.active) this.startHoldMusic(); else music = false;
    }
    try {
      return await query;
    } finally {
      if (music) await this.stopHoldMusic();
    }
  }

  /**
   * Multi-turn conversation with a claude-api-server.
   * @param {Function} [opts.onResponse] - (response) => 'continue' | 'stop'
   * @param {Function} [opts.voiceLine] - (response, line) => line, die gesprochene Zeile anpassen (z. B. Durchwahl)
   * @param {Function} [opts.beforeSay] - (response) => 'stop' to handle it before the voice line is spoken
   * @param {number} [opts.firstSilenceMs] - after the greeting: if the caller says
   *   nothing (or nothing understandable) within this time, call opts.onFirstSilence()
   *   (once) and keep listening
   * @param {Array} [opts.silenceHints] - further steps after that, in order:
   *   [{ ms, run }] – still nothing after `ms` → await run(), keep listening
   * @param {Function} [opts.beforeAsk] - (transcript) => 'stop' to handle it without Claude
   * @param {Function} [opts.extraPrompt] - (transcript) => text appended to devicePrompt for this turn
   * @param {string} [opts.firstTranscript] - the caller already spoke (PBX speech pause):
   *   use this as the first utterance instead of listening; silence hints are skipped
   */
  async converse(apiUrl, { greeting, devicePrompt, timeout, maxTurns = 20, onResponse,
    firstSilenceMs = 0, onFirstSilence, silenceHints = [], beforeAsk, extraPrompt, thinkingPhrases,
    firstTranscript, maxSilentTurns = 3, callbacks = true, endText, beforeSay, afterHangup, voiceLine, menuTarget } = {}) {
    // Aufgelegt nach dem Satz → Auftrag trotzdem ausführen (Standard: wo Rückrufe erlaubt sind)
    const finishOnHangup = afterHangup !== undefined ? afterHangup
      : callbacks && !(this.device && this.device.after_hangup === false);
    this.endReason = '';
    this.autoCallback = finishOnHangup && autoCallbackAllowed(this.device, this.pbxCaller, this.callerId);
    if (greeting) await this.say(greeting, { minSpeechMs: this.greetingBargeInMs() });
    const hints = firstTranscript ? [] : [
      ...(firstSilenceMs > 0 && onFirstSilence ? [{ ms: firstSilenceMs, run: onFirstSilence }] : []),
      ...silenceHints.filter(h => h && h.ms > 0 && h.run)];
    let pending = firstTranscript ? String(firstTranscript).trim() : '';
    if (pending) log('CONVERSATION already said (PBX): "' + pending + '"');

    let turn = 0;
    let silent = 0; // Runden ohne ein Wort in Folge – irgendwann auflegen statt minutenlang offen zu bleiben
    while (turn < maxTurns && this.active && !this.handedOff) {
      turn++;
      log('CONVERSATION Turn ' + turn + '/' + maxTurns + ' (' + apiUrl + ')');

      const hint = turn === 1 && hints.length ? hints[0] : null;
      const helligkeit = typeof this.ziffern === 'string';
      let transcript = pending || await this.listen(helligkeit ? { noSpeechMs: HELLIGKEIT_MS } : hint ? { noSpeechMs: hint.ms }
        : { rejectedMs: silent ? 0 : NACHFRAGE_MS });   // nur einmal: Musik im Raum soll nicht zum Auflegen führen
      pending = '';
      if (helligkeit) {
        const z = this.ziffern;
        this.ziffern = null;
        if (!transcript && this.active && !this.handedOff) {
          if (/^\d\d$/.test(z)) transcript = helligkeitsAuftrag(z);
          else if (z === '0' && menuTarget) transcript = 'Null';
          else if (this.lastListenSilent) {
            log('HELLIGKEIT keine Eingabe – lege auf');
            this.endReason = 'silence';
            return;
          }
        }
      }
      if (this.handedOff) break;
      if (!this.active) {
        if (transcript && finishOnHangup && !isGoodbye(transcript)) {
          await this.finishAfterHangup(apiUrl, transcript, { devicePrompt, extraPrompt, timeout });
        }
        break;
      }
      if (!transcript && hint) {
        hints.shift();
        await hint.run();
        turn--; // the hint does not count as a turn
        continue;
      }
      hints.length = 0; // the caller spoke – no more silence hints
      // Abgebrochen, aber nichts Verständliches (Echo, Geräusch): den unterbrochenen Satz einmal neu sagen,
      // diesmal nur nach längerem Sprechen unterbrechbar – statt „nichts verstanden“ (Julian 14.12.)
      // Nicht von vorn (Julian 15.12.: „Ansagen wiederholen sich doppelt“), sondern ab der Abbruchstelle
      // etwas zurück weiterreden; ohne Position nur kurze Sätze ganz wiederholen, lange gar nicht.
      if (!transcript && this.lastListenBarged && this._interrupted) {
        const again = this._interrupted;
        this._interrupted = null;
        const seek = resumeOffset(again);
        if (seek > 0) {
          log('BARGE-IN ohne Text – spreche ab der Abbruchstelle weiter');
          await this.say(again.text, { minSpeechMs: BARGE_IN_REPEAT_MS, url: again.url, seekOffset: seek });
        } else if (seek === 0) {
          log('BARGE-IN ohne Text – Satz war erst angefangen, sage ihn noch einmal');
          await this.say(again.text, { minSpeechMs: BARGE_IN_REPEAT_MS, url: again.url });
        } else {
          log('BARGE-IN ohne Text – Abbruchstelle unbekannt, kein Wiederholen');
        }
        turn--;
        continue;
      }
      this._interrupted = null;
      if (!transcript) {
        silent++;
        if (maxSilentTurns > 0 && silent >= maxSilentTurns) {
          log('CONVERSATION ' + silent + ' Runden Stille – lege auf');
          await this.say('Ich höre nichts mehr. Ich lege jetzt auf.');
          this.endReason = 'silence';
          return;
        }
        await this.say("Ich habe nichts verstanden. Bist du noch da?");
        continue;
      }
      silent = 0;

      if (isGoodbye(transcript)) {
        await this.say("Auf Wiederhören! Ruf gerne jederzeit wieder an.");
        this.endReason = 'goodbye';
        return;
      }

      // Alleinstehendes „Null“ → ins Menü der Anlage (Plan 22.12.); nicht direkt nach einer Rückfrage des Agenten
      if (menuTarget && isBareNull(transcript) && !/\?\s*$/.test(this.lastSaid || '')) {
        log('MENÜ „Null“ gesagt -> ' + menuTarget);
        await this.say('Ich geb dir das Menü.');
        this.handedOff = true;
        try { await this.transfer(menuTarget); return; } catch (err) {
          log('MENÜ transfer failed: ' + err.message);
          this.handedOff = false;
          await this.say('Das Menü klappt gerade nicht – wähl bitte selbst die ' + String(menuTarget).split('').join(' ') + '.');
          continue;
        }
      }
      if (beforeAsk && (await beforeAsk(transcript)) === 'stop') return;
      if (this.handedOff) break;

      const extra = extraPrompt ? await extraPrompt(transcript) : '';
      const prompt = [devicePrompt || '', extra, callbacks ? CALLBACK_HINT : ''].filter(Boolean).join('\n');
      let response;
      try {
        response = await this.askClaude(apiUrl, transcript, { devicePrompt: prompt, timeout, thinkingPhrases });
      } catch (err) {
        // Aufgelegt und die Anfrage scheitert (Timeout/Fehler): trotzdem kurz zurückrufen und das sagen
        if (!this.active && this.autoCallback) await this.callBackWithAnswer(null, apiUrl, transcript, { error: err });
        throw err;
      }
      if (this.handedOff) break;
      if (!this.active) {
        // Aufgelegt, während der Agent noch nachdachte: Werkzeuge sind gelaufen, Rückruf(e) trotzdem anlegen
        if (finishOnHangup) await this.finishAfterHangup(apiUrl, transcript, { devicePrompt: prompt, timeout, response });
        break;
      }

      // beforeSay: die Antwort vor dem Vorlesen abfangen (z. B. Konferenz: sofort handeln, kurz bestätigen)
      if (beforeSay && (await beforeSay(response)) === 'stop') return;
      const line = extractVoiceLine(response, (this.device && this.device.max_voice_words) || 60);
      await this.say(voiceLine ? voiceLine(response, line) : line);
      if (callbacks) {
        const cb = scheduleCallbacks(response, { callerId: this.callerId, device: this.device && this.device.extension });
        if (cb.failed.length) await this.say('Den Rückruf konnte ich leider nicht anlegen.');
      }
      const weiter = onResponse && await onResponse(response);
      if (weiter === 'stop') return;
      if (weiter === 'helligkeit') this.ziffern = '';   // ab jetzt sammelt taste() zwei Ziffern
    }

    if (turn >= maxTurns && this.active && !this.handedOff) {
      this.endReason = 'maxturns';
      if (endText !== null) await this.say(endText || "Wir haben jetzt schon eine Weile gesprochen. Auf Wiederhören!");
    }
  }

  /**
   * Aufgelegt, während die Antwort ausstand: Anfrage zu Ende laufen lassen, dann EIN Rückruf mit der Antwort
   * (hat das Modell selbst ⏰ RÜCKRUF gesetzt, nur dieser). Fehler/Zeitüberschreitung → kurzer Rückruf mit Hinweis.
   */
  async callBackWithAnswer(ask, apiUrl, transcript, { devicePrompt, extraPrompt, response, error } = {}) {
    const ext = String((this.device && this.device.extension) || '');
    const to = String((this.pbxCaller && this.pbxCaller.ext) || this.callerId);
    let r = response;
    let line;
    try {
      if (error) throw error;
      if (r == null) {
        log('AFTER-HANGUP führe aus (Rückruf mit Antwort): "' + transcript + '"');
        this.usedApis.add(apiUrl);
        const extra = extraPrompt ? await extraPrompt(transcript) : '';
        r = await ask(transcript, [devicePrompt || '', extra, CALLBACK_HINT, AFTER_HANGUP_ANSWER].filter(Boolean).join('\n'));
      }
      r = weckerAlsRueckruf(r, this.callerId);
      if (HAS_CALLBACK_RE.test(r)) {
        const cb = scheduleCallbacks(r, { callerId: to, device: ext });
        log('AFTER-HANGUP Modell hat selbst Rückruf gesetzt (' + cb.ok + ') – kein zweiter');
        return r;
      }
      line = extractVoiceLine(r) || 'Ich habe es erledigt.';
    } catch (err) {
      log('AFTER-HANGUP Anfrage fehlgeschlagen: ' + err.message);
      line = /timeout|zeit/i.test(err.message) ? 'Deine Anfrage hat leider zu lange gedauert und wurde abgebrochen.'
        : 'Deine Anfrage hat leider nicht geklappt.';
    }
    const message = (((this.device && this.device.callback_intro) || 'Du hattest aufgelegt.') + ' ' + line).slice(0, 480);
    try {
      const w = require('./callback-watch').add({ to, message, device: ext, minutes: 0, conversation: true, retries: 1,
        context: ('Rückruf nach Auflegen. Er hatte gesagt: "' + transcript + '". Deine Antwort war: "' + line + '"').slice(0, 1000) });
      log('AFTER-HANGUP Rückruf mit Antwort ' + w.id + ' an ' + to);
    } catch (err) {
      log('AFTER-HANGUP Rückruf abgelehnt: ' + err.message);
    }
    return r;
  }

  /**
   * The caller hung up right after speaking: still carry out his request (no audio),
   * and if a question is left, call him back (⏰ RÜCKRUF with gespraech:true).
   * @param {string} [opts.response] - Claude already answered (caller hung up while it was thinking)
   */
  async finishAfterHangup(apiUrl, transcript, { devicePrompt, extraPrompt, timeout, response } = {}) {
    const bridge = this.options.claudeBridge;
    const ask = (text, prompt) => bridge.query(text, { callId: this.callUuid, caller: this.callerId, kennung: this.kennung,
      devicePrompt: prompt, apiUrl, timeout });
    try {
      let r = response;
      if (this.autoCallback) return await this.callBackWithAnswer(ask, apiUrl, transcript, { devicePrompt, extraPrompt, response });
      if (r == null) {
        log('AFTER-HANGUP führe aus: "' + transcript + '"');
        this.usedApis.add(apiUrl);
        const extra = extraPrompt ? await extraPrompt(transcript) : '';
        r = await ask(transcript, [devicePrompt || '', extra, CALLBACK_HINT, AFTER_HANGUP_HINT].filter(Boolean).join('\n'));
      } else if (!HAS_CALLBACK_RE.test(r) && /\?\s*$/.test(extractVoiceLine(r))) {
        log('AFTER-HANGUP Rückfrage nicht gehört – Rückruf');
        r = await ask(AFTER_HANGUP_QUESTION, [devicePrompt || '', CALLBACK_HINT].filter(Boolean).join('\n'));
      }
      r = weckerAlsRueckruf(r, this.callerId);
      const cb = scheduleCallbacks(r, { callerId: this.callerId, device: this.device && this.device.extension,
        nurIntern: this.rueckrufNurIntern });
      log('AFTER-HANGUP fertig (' + cb.ok + ' Rückruf(e)' + (cb.failed.length ? ', ' + cb.failed.length + ' abgelehnt' : '') + ')');
      return r;
    } catch (err) {
      log('AFTER-HANGUP fehlgeschlagen: ' + err.message);
      return null;
    }
  }

  /**
   * Blind transfer via SIP REFER. The PBX takes over the caller and
   * hangs up our leg once the transfer succeeds.
   */
  async transfer(target) {
    const domain = (this.device && this.device.sipDomain) || process.env.SIP_DOMAIN;
    const referTo = '<sip:' + String(target).replace(/#/g, '%23') + '@' + domain + '>';   // „#“ ist in SIP-URIs nicht erlaubt
    log('TRANSFER ' + this.callUuid + ' -> ' + referTo);

    // The PBX accepts the REFER (202) first and reports the real outcome by
    // NOTIFY (message/sipfrag), e.g. "SIP/2.0 404 Not Found" if the target
    // does not exist. Listen before sending, NOTIFY can come back at once.
    const outcome = waitForReferOutcome(this.dialog, TRANSFER_NOTIFY_MS);

    const res = await this.dialog.request({
      method: 'REFER',
      headers: {
        'Refer-To': referTo,
        'Referred-By': '<sip:' + this.device.extension + '@' + domain + '>'
      }
    });
    if (res.status !== 202 && res.status !== 200) {
      outcome.cancel();
      throw new Error('REFER rejected: ' + res.status + ' ' + res.reason);
    }
    const result = await outcome.promise;
    log('TRANSFER ' + this.callUuid + ' outcome: ' + (result ? result.code + ' ' + result.reason : 'no final NOTIFY'));
    if (result && result.code >= 300) {
      const err = new Error('Transfer failed at PBX: ' + result.code + ' ' + result.reason);
      err.sipStatus = result.code;
      throw err;
    }
    // Give the PBX time to take over the caller (it hangs up our leg)
    if (this.active) await Promise.race([sleep(5000), new Promise(r => this.dialog.once('destroy', r))]);
  }


  async close() {
    ACTIVE_CALLS.delete(this);
    for (const apiUrl of this.usedApis) {
      try { await this.options.claudeBridge.endSession(this.callUuid, apiUrl); } catch (e) {}
    }
    if (this.forkRunning) {
      try { await this.endpoint.forkAudioStop(); } catch (e) {}
    }
    try { this.dialog.destroy(); } catch (e) {}
  }
}

module.exports = { CallSession, tonPause, ACTIVE_CALLS, isBareNull, pickNoRepeat, getRandomThinkingPhrase, THINKING_PHRASES, waitNoticeDelay, autoCallbackAllowed, HANGUP_HINT_TEXT, resumeOffset, waitForReferOutcome, scheduleCallbacks, weckerAlsRueckruf, CALLBACK_HINT, AFTER_HANGUP_HINT, extractVoiceLine, isGoodbye, parseYesNo, sleep };
