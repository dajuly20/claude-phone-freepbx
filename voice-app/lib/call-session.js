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
  "Grübeln...",
  "Nachdenken...",
  "Überlegen...",
  "Sinnieren...",
  "Am Abwägen...",
  "Orakel befragen...",
  "Wissen beschwören...",
  "Neuronale Pfade aktivieren...",
  "Zugriff auf den Mainframe...",
  "Die Leere befragen...",
  "Lass mich kurz überlegen...",
  "Verarbeite...",
  "Hmm, interessante Frage...",
  "Einen Moment...",
  "Ich durchsuche mein Gehirn...",
];

const TRANSFER_NOTIFY_MS = 8000;

// Every agent may schedule callbacks: one line per callback in its answer.
const CALLBACK_RE = /⏰\s*RÜCKRUF:\s*(\{[^\n]*\})/g;
const CALLBACK_HINT = '[RÜCKRUF] Du kannst Rückrufe anlegen – an den Anrufer oder an jede andere Nummer ' +
  '(Nebenstelle, Wählnummer oder extern mit 0…/+49…). Dafür zusätzlich zur VOICE_RESPONSE je Rückruf eine Zeile: ' +
  '⏰ RÜCKRUF: {"an":"<nummer, leer = Anrufer>","in_minuten":10,"ansage":"<was beim Anruf gesagt wird>"} ' +
  '– statt in_minuten auch "um":"19:30" (deutsche Zeit) oder "wenn":{"entity":"vacuum.stroborobo",' +
  '"werte":"cleaning","attribut":"status"} (ruft an, sobald Home Assistant in den Wert wechselt). ' +
  'Sag dem Anrufer kurz, wann wer angerufen wird.';

/**
 * Create the callbacks an agent asked for (⏰ RÜCKRUF lines).
 * @returns {{ok: number, failed: string[]}}
 */
function scheduleCallbacks(response, { callerId, device } = {}) {
  const callbackWatch = require('./callback-watch');
  const result = { ok: 0, failed: [] };
  for (const m of String(response || '').matchAll(CALLBACK_RE)) {
    try {
      const j = JSON.parse(m[1]);
      const wenn = j.wenn || {};
      const w = callbackWatch.add({
        to: j.an || callerId, message: j.ansage, device: device,
        minutes: j.in_minuten, at: j.um,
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

function getRandomThinkingPhrase(phrases) {
  const list = phrases && phrases.length ? phrases : THINKING_PHRASES;
  return list[Math.floor(Math.random() * list.length)];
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
function extractVoiceLine(response) {
  // Priority 1: VOICE_RESPONSE (new format)
  var voiceMatch = response.match(/🗣️\s*VOICE_RESPONSE:\s*([^\n]+)/im);
  if (voiceMatch) {
    var text = voiceMatch[1].trim().replace(/\*+/g, '').replace(/\[.*?\]/g, '').trim();
    if (text && text.split(/\s+/).length <= 60) {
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

    dialog.on('destroy', () => { this.active = false; });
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

  /** Stop whatever is being played right now */
  async breakPlayback() {
    try { await this.endpoint.api('uuid_break', this.endpoint.uuid + ' all'); } catch (e) {}
  }

  async play(url) {
    if (!this.active || this.handedOff) return;
    try {
      await this.endpoint.play(url);
    } catch (e) {
      log('PLAY failed, continuing: ' + e.message);
    }
  }

  async say(text) {
    if (!this.active) return;
    log('SAY: "' + text + '"');
    const url = await this.options.ttsService.generateSpeech(text, this.voiceId);
    await this.play(url);
  }

  /** Background hold music, stopped by stopHoldMusic() */
  startHoldMusic() {
    if (!this.active) return;
    this.endpoint.play(HOLD_MUSIC_URL).catch(function() {
      log('MUSIC: Hold music failed, continuing');
    });
  }

  async stopHoldMusic() {
    try {
      await this.endpoint.api('uuid_break', this.endpoint.uuid);
    } catch (e) {}
  }

  /**
   * Wait for one utterance and transcribe it.
   * @param {number} [opts.noSpeechMs] - give up early if nobody starts speaking;
   *   then this.lastListenSilent is true
   * @returns {Promise<string|null>} transcript, or null on silence/unclear
   */
  async listen({ timeoutMs = 30000, noSpeechMs = 0 } = {}) {
    this.lastListenSilent = false;
    await this.startListening();
    await this.play(READY_BEEP_URL);
    if (!this.active) return null;

    this.audio.setCaptureEnabled(true);
    log('LISTEN Waiting for speech...');
    let utterance = null;
    try {
      utterance = await this.audio.waitForUtterance({ timeoutMs, noSpeechMs });
    } catch (err) {
      if (err.code === 'NO_SPEECH') this.lastListenSilent = true;
      log('LISTEN Timeout: ' + err.message);
    }
    this.audio.setCaptureEnabled(false);
    if (!utterance || !this.active) return null;

    await this.play(GOTIT_BEEP_URL);
    let transcript;
    try {
      transcript = await this.options.whisperClient.transcribe(utterance.audio, {
        format: 'pcm',
        sampleRate: 16000
      });
    } catch (err) {
      // Tell the caller instead of going silent, then end the call
      const noCredits = err.status === 429 && /quota|credit/i.test(err.code + ' ' + err.message);
      log('WHISPER failed: ' + (err.status || '') + ' ' + (err.code || '') + ' ' + err.message);
      await this.say(noCredits
        ? 'Die Spracherkennung ist gerade nicht verfügbar: Das OpenAI-Guthaben ist aufgebraucht.'
        : 'Die Spracherkennung funktioniert gerade nicht. Bitte versuch es später noch einmal.');
      throw new Error('Speech recognition unavailable: ' + err.message);
    }
    log('WHISPER: "' + transcript + '"');
    return transcript && transcript.trim().length >= 2 ? transcript : null;
  }

  /** Ask a claude-api-server, with thinking phrase + hold music */
  async askClaude(apiUrl, transcript, { devicePrompt, timeout, thinkingPhrases } = {}) {
    this.usedApis.add(apiUrl);

    // THINKING FEEDBACK
    // Capped at 3s: ElevenLabs occasionally "hallucinates" an oversized
    // clip (10+ seconds) for short filler phrases. Waiting for the full
    // clip in that case would leave the caller in dead air, so we give up
    // waiting after 3s and move on (the clip keeps playing in the background).
    const thinkingUrl = await this.options.ttsService.generateSpeech(getRandomThinkingPhrase(thinkingPhrases), this.voiceId);
    if (this.active) {
      await Promise.race([this.play(thinkingUrl), sleep(3000)]);
    }
    this.startHoldMusic();

    const response = await this.options.claudeBridge.query(transcript, {
      callId: this.callUuid,
      caller: this.callerId,
      devicePrompt: devicePrompt,
      apiUrl: apiUrl,
      timeout: timeout
    });

    await this.stopHoldMusic();
    return response;
  }

  /**
   * Multi-turn conversation with a claude-api-server.
   * @param {Function} [opts.onResponse] - (response) => 'continue' | 'stop'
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
    firstTranscript, maxSilentTurns = 3, callbacks = true, endText, beforeSay } = {}) {
    this.endReason = '';
    if (greeting) await this.say(greeting);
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
      const transcript = pending || await this.listen(hint ? { noSpeechMs: hint.ms } : {});
      pending = '';
      if (!this.active || this.handedOff) break;
      if (!transcript && hint) {
        hints.shift();
        await hint.run();
        turn--; // the hint does not count as a turn
        continue;
      }
      hints.length = 0; // the caller spoke – no more silence hints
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

      if (beforeAsk && (await beforeAsk(transcript)) === 'stop') return;
      if (this.handedOff) break;

      const extra = extraPrompt ? await extraPrompt(transcript) : '';
      const prompt = [devicePrompt || '', extra, callbacks ? CALLBACK_HINT : ''].filter(Boolean).join('\n');
      const response = await this.askClaude(apiUrl, transcript, { devicePrompt: prompt, timeout, thinkingPhrases });
      if (!this.active || this.handedOff) break;

      // beforeSay: die Antwort vor dem Vorlesen abfangen (z. B. Konferenz: sofort handeln, kurz bestätigen)
      if (beforeSay && (await beforeSay(response)) === 'stop') return;
      await this.say(extractVoiceLine(response));
      if (callbacks) {
        const cb = scheduleCallbacks(response, { callerId: this.callerId, device: this.device && this.device.extension });
        if (cb.failed.length) await this.say('Den Rückruf konnte ich leider nicht anlegen.');
      }
      if (onResponse && (await onResponse(response)) === 'stop') return;
    }

    if (turn >= maxTurns && this.active && !this.handedOff) {
      this.endReason = 'maxturns';
      if (endText !== null) await this.say(endText || "Wir haben jetzt schon eine Weile gesprochen. Auf Wiederhören!");
    }
  }

  /**
   * Blind transfer via SIP REFER. The PBX takes over the caller and
   * hangs up our leg once the transfer succeeds.
   */
  async transfer(target) {
    const domain = (this.device && this.device.sipDomain) || process.env.SIP_DOMAIN;
    const referTo = '<sip:' + target + '@' + domain + '>';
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
    for (const apiUrl of this.usedApis) {
      try { await this.options.claudeBridge.endSession(this.callUuid, apiUrl); } catch (e) {}
    }
    if (this.forkRunning) {
      try { await this.endpoint.forkAudioStop(); } catch (e) {}
    }
    try { this.dialog.destroy(); } catch (e) {}
  }
}

module.exports = { CallSession, waitForReferOutcome, scheduleCallbacks, CALLBACK_HINT, extractVoiceLine, isGoodbye, parseYesNo, sleep };
