/**
 * Shared Conversation Loop
 * Extracted from sip-handler.js for use by both inbound and outbound calls
 *
 * Features:
 * - VAD-based speech detection
 * - DTMF # key to end speech early
 * - Whisper transcription
 * - Claude API integration
 * - TTS response generation
 * - Turn-taking audio cues (beeps)
 * - Hold music during processing
 */

const { setTimeout: sleep } = require('node:timers/promises');
const logger = require('./logger');
const hostControl = require('./host-control');

// Audio cue URLs
const READY_BEEP_URL = 'http://127.0.0.1:3000/static/ready-beep.wav';
const GOTIT_BEEP_URL = 'http://127.0.0.1:3000/static/gotit-beep.wav';
const HOLD_MUSIC_URL = process.env.HOLD_MUSIC_URL || 'http://127.0.0.1:3000/static/hold-music.mp3';

// Claude Code-style thinking phrases
const THINKING_PHRASES = [
  // Nur Notnagel für Nebenstellen ohne eigene Liste – jede Figur hat eigene Sprüche (stimmen/text-varianten.md, 23.12.)
  "Einen Moment bitte.",
  "Ich schaue kurz nach.",
];

let lastThinking = null;
function getRandomThinkingPhrase(phrases) {
  const list = phrases && phrases.length ? phrases : THINKING_PHRASES;   // je Agent eigene (thinking_phrases)
  const pool = list.length > 1 ? list.filter(x => x !== lastThinking) : list;   // nie zweimal derselbe
  lastThinking = pool[Math.floor(Math.random() * pool.length)];
  return lastThinking;
}

function isGoodbye(transcript) {
  const lower = transcript.toLowerCase().trim();
  const goodbyePhrases = ['goodbye', 'good bye', 'bye', 'hang up', 'end call', "that's all", 'thats all', 'tschüss', 'auf wiederhören', 'auf wiedersehen', 'das wars', "das war's"];
  return goodbyePhrases.some(phrase => {
    return lower === phrase || lower.includes(` ${phrase}`) ||
           lower.startsWith(`${phrase} `) || lower.endsWith(` ${phrase}`);
  });
}

/**
 * Extract voice-friendly line from Claude's response
 * Priority: VOICE_RESPONSE > CUSTOM COMPLETED > COMPLETED > first sentence
 */
const EINSPRUCH_MS = 3000;
const AUFLEGEN_RE = /📴\s*AUFLEGEN/i;
const mitschnitt = require('./mitschnitt');

function extractVoiceLine(response) {
  /**
   * Clean markdown and formatting from text for speech
   */
  function cleanForSpeech(text) {
    return text
      .replace(/\*+/g, '')              // Remove bold/italic markers
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')  // Convert [text](url) to just text
      .replace(/\[([^\]]+)\]/g, '$1')   // Remove remaining brackets
      .trim();
  }

  // Priority 1: Check for new VOICE_RESPONSE line (voice-optimized content)
  const voiceMatch = response.match(/🗣️\s*VOICE_RESPONSE:\s*([^\n]+)/im);
  if (voiceMatch) {
    const text = cleanForSpeech(voiceMatch[1]);
    const wordCount = text.split(/\s+/).filter(w => w.length > 0).length;

    // Accept if under 60 words
    if (text && wordCount <= 60) {
      return text;
    }

    // If too long, log warning but continue to next fallback
    logger.warn('VOICE_RESPONSE too long, falling back', { wordCount, maxWords: 60 });
  }

  // Priority 2: Check for legacy CUSTOM COMPLETED line
  const customMatch = response.match(/🗣️\s*CUSTOM\s+COMPLETED:\s*(.+?)(?:\n|$)/im);
  if (customMatch) {
    const text = cleanForSpeech(customMatch[1]);
    if (text && text.split(/\s+/).length <= 50) {
      return text;
    }
  }

  // Priority 3: Check for standard COMPLETED line
  const completedMatch = response.match(/🎯\s*COMPLETED:\s*(.+?)(?:\n|$)/im);
  if (completedMatch) {
    return cleanForSpeech(completedMatch[1]);
  }

  // Priority 4: Fallback to first sentence
  const firstSentence = response.split(/[.!?]/)[0];
  if (firstSentence && firstSentence.length < 500) {
    return firstSentence.trim();
  }

  // Last resort: truncate
  return response.substring(0, 500).trim();
}

/** Auftragsanruf: fehlt die VOICE_RESPONSE-Marke, alles sprechen – sonst ginge „Stimmt das so?“ verloren */
function auftragSprechtext(response) {
  const text = response.replace(AUFLEGEN_RE, '').replace(mitschnitt.MARKE_RE, '');
  const marke = text.match(/🗣️\s*VOICE_RESPONSE:\s*([^\n]+)/i);
  return (marke ? marke[1] : text.replace(/^.*🎯.*$/gm, '')).replace(/[*\s]+/g, ' ').trim().slice(0, 600);
}

/**
 * Run the conversation loop
 *
 * @param {Object} endpoint - FreeSWITCH endpoint
 * @param {Object} dialog - SIP dialog
 * @param {string} callUuid - Unique call identifier
 * @param {Object} options - Configuration options
 * @param {Object} options.audioForkServer - WebSocket audio fork server
 * @param {Object} options.whisperClient - Whisper transcription client
 * @param {Object} options.claudeBridge - Claude API bridge
 * @param {Object} options.ttsService - TTS service
 * @param {number} options.wsPort - WebSocket port
 * @param {string} [options.initialContext] - Context for outbound calls (why we're calling)
 * @param {boolean} [options.skipGreeting=false] - Skip greeting (for outbound, greeting already played)
 * @param {number} [options.maxTurns=20] - Maximum conversation turns
 * @param {Function} [options.notiere] - (wer, text): Auftragsanruf bei Fremden, schreibt mit; ohne Pieptöne und Wartemusik
 * @param {Promise} [options.bereit] - vor der ersten Frage abwarten (Claude-Sitzung wird schon angelegt)
 * @returns {Promise<void>}
 */
async function runConversationLoop(endpoint, dialog, callUuid, options) {
  const {
    audioForkServer,
    whisperClient,
    claudeBridge,
    ttsService: rawTts,
    wsPort,
    initialContext = null,
    skipGreeting = false,
    deviceConfig: rawDeviceConfig = null,
    maxTurns = 20,
    notiere = null,
    bereit = null
  } = options;
  // Hotlines mit Wissensdatenbank: angerufene Nummern außerhalb der Anlage bekommen den Dienst ohne Werkzeuge (24.12.)
  const deviceConfig = rawDeviceConfig?.agent_extern && !/^\d{2,4}$/.test(String(options.callee || ''))
    ? require('./extension-handlers').ohneNachschlagen(rawDeviceConfig) : rawDeviceConfig;
  // Ersatzstimme: einmal pro Anruf vorher die Fräulein-Ansage (wie CallSession.speech)
  let ersatzAngesagt = false;
  const ttsService = {
    async generateSpeech(text, voice) {
      const info = {};
      const url = await rawTts.generateSpeech(text, voice, info);
      if (info.fallback && !ersatzAngesagt) {
        ersatzAngesagt = true;
        const hinweis = rawTts.ersatzHinweisUrl && rawTts.ersatzHinweisUrl();
        if (hinweis) await endpoint.play(hinweis).catch(() => {});
      }
      return url;
    }
  };

  // Extract devicePrompt and voiceId from deviceConfig (for Cephanie etc)
  const devicePrompt = deviceConfig?.prompt || null;
  // claude-api-server for this extension (phone book: agent, or whichever
  // address of the host currently answers); undefined → CLAUDE_API_URL
  let apiUrl = deviceConfig?.agent || undefined;
  // Fräulein: nur Julian bekommt den Dienst mit voller Wissensdatenbank, alle anderen Angerufenen agent_wg (23.12.)
  if (deviceConfig?.agent_wg && !require('./contacts').isOwner(options.callee)) apiUrl = deviceConfig.agent_wg;
  if (!apiUrl && deviceConfig?.hostConfig) {
    apiUrl = (await hostControl.findClaudeApi(deviceConfig.hostConfig)) || undefined;
  }
  const voiceId = deviceConfig?.voiceId || null;  // null = use default Morpheus voice
  let session = null;
  let forkRunning = false;
  let callActive = true;
  let dtmfHandler = null;

  // Track when call ends to prevent operations on dead endpoints
  const onDialogDestroy = () => {
    callActive = false;
    logger.info('Call ended (dialog destroyed)', { callUuid });
  };

  try {
    logger.info('Conversation loop starting', {
      callUuid,
      skipGreeting,
      hasInitialContext: !!initialContext
    });

    // Listen for call end
    dialog.on('destroy', onDialogDestroy);

    // Play greeting (skip for outbound where initial message already played)
    if (!skipGreeting && callActive) {
      const greetingUrl = await ttsService.generateSpeech(
        "Hallo! Hier ist Morpheus. Wie kann ich dir helfen?",
        voiceId
      );
      await endpoint.play(greetingUrl);
    }

    // Prime Claude with context if this is an outbound call (NON-BLOCKING)
    // Fire-and-forget: we don't use the response, just establishing session context
    if (initialContext && callActive && !notiere) {
      logger.info('Priming Claude with outbound context (non-blocking)', { callUuid });
      claudeBridge.query(
        `[SYSTEM CONTEXT - DO NOT REPEAT]: You just called the user to tell them: "${initialContext}". They have answered. Now listen to their response and help them.`,
        { callId: callUuid, devicePrompt: devicePrompt, apiUrl: apiUrl, isSystemPrime: true }
      ).catch(err => logger.warn('Prime query failed', { callUuid, error: err.message }));
    }

    // Check if call is still active before starting audio fork
    if (!callActive) {
      logger.info('Call ended before audio fork could start', { callUuid });
      return;
    }

    // Start audio fork for entire call
    const wsUrl = `ws://127.0.0.1:${wsPort}/${encodeURIComponent(callUuid)}`;

    // Use try-catch for expectSession to handle race conditions
    let sessionPromise;
    try {
      sessionPromise = audioForkServer.expectSession(callUuid, { timeoutMs: 10000 });
    } catch (err) {
      logger.warn('Failed to set up session expectation', { callUuid, error: err.message });
      return;
    }

    await endpoint.forkAudioStart({
      wsUrl,
      mixType: 'mono',
      sampling: '16k'
    });
    forkRunning = true;

    try {
      session = await sessionPromise;
      logger.info('Audio fork connected', { callUuid });
    } catch (err) {
      logger.warn('Audio fork session failed', { callUuid, error: err.message });
      // Cancel the pending expectation if still there
      audioForkServer.cancelExpectation && audioForkServer.cancelExpectation(callUuid);
      return;
    }

    // Set up DTMF handler for # key
    dtmfHandler = (evt) => {
      const digit = evt.dtmf || evt.digit;
      logger.info('DTMF received', { callUuid, digit });

      if (digit === '#' && session) {
        logger.info('DTMF # pressed - forcing utterance finalization', { callUuid });
        session.forceFinalize();
      }
    };

    // Enable DTMF detection on endpoint
    try {
      // Tell FreeSWITCH to detect DTMF
      await endpoint.api('uuid_recv_dtmf', `${endpoint.uuid} true`);
      endpoint.on('dtmf', dtmfHandler);
      logger.info('DTMF detection enabled', { callUuid });
    } catch (err) {
      logger.warn('Failed to enable DTMF detection', { callUuid, error: err.message });
      // Continue without DTMF - not critical
    }

    // Emit session event for external monitoring
    if (audioForkServer.emit) {
      audioForkServer.emit('session', session);
    }
    console.log('[AUDIO] New session for call ' + callUuid);

    // Main conversation loop
    let turnCount = 0;
    let stille = 0;
    let verabschiedet = false;

    while (turnCount < maxTurns && callActive) {
      turnCount++;
      logger.info('Conversation turn', { callUuid, turn: turnCount, maxTurns });

      // Check if call is still active
      if (!callActive) {
        logger.info('Call ended during turn', { callUuid, turn: turnCount });
        break;
      }

      // ============================================
      // READY BEEP: Signal "your turn to speak"
      // ============================================
      try {
        if (callActive && !notiere) await endpoint.play(READY_BEEP_URL);
      } catch (e) {
        if (!callActive) break;
        logger.warn('Ready beep failed', { callUuid, error: e.message });
      }

      // Enable capture and wait for speech
      session.setCaptureEnabled(true);
      logger.info('Waiting for speech (press # to send immediately)', { callUuid });

      let utterance = null;
      try {
        utterance = await session.waitForUtterance({ timeoutMs: 30000, noSpeechMs: verabschiedet ? EINSPRUCH_MS : 0 });
        logger.info('Got utterance', { callUuid, bytes: utterance.audio.length, reason: utterance.reason });
      } catch (err) {
        if (!callActive) break;
        logger.info('Utterance timeout', { callUuid, error: err.message });
      }

      session.setCaptureEnabled(false);

      // Check if call ended during speech detection
      if (!callActive) {
        logger.info('Call ended during speech detection', { callUuid });
        break;
      }

      // Handle no speech
      if (!utterance) {
        if (verabschiedet) break;
        if (notiere && ++stille >= 2) {
          notiere('system', 'Niemand hat gesprochen, aufgelegt');
          break;
        }
        const promptUrl = await ttsService.generateSpeech(
          notiere ? "Hallo, sind Sie noch da?" : "Ich habe nichts gehört. Bist du noch da?",
          voiceId
        );
        if (callActive) await endpoint.play(promptUrl);
        continue;
      }

      // ============================================
      // GOT-IT BEEP: Signal "I heard you, processing"
      // ============================================
      try {
        if (callActive && !notiere) await endpoint.play(GOTIT_BEEP_URL);
      } catch (e) {
        if (!callActive) break;
        logger.warn('Got-it beep failed', { callUuid, error: e.message });
      }

      // Transcribe
      const transcript = await whisperClient.transcribe(utterance.audio, {
        format: 'pcm',
        sampleRate: 16000
      });

      logger.info('Transcribed', { callUuid, transcript });

      // Handle empty transcription
      if (!transcript || transcript.trim().length < 2) {
        const clarifyUrl = await ttsService.generateSpeech(
          notiere ? "Entschuldigung, das habe ich nicht verstanden. Können Sie das bitte wiederholen?"
            : "Entschuldigung, das habe ich nicht verstanden. Kannst du das wiederholen?",
          voiceId
        );
        if (callActive) await endpoint.play(clarifyUrl);
        continue;
      }

      stille = 0;
      if (notiere) notiere('gegenüber', transcript);

      // Handle goodbye
      if (isGoodbye(transcript)) {
        if (verabschiedet) break;
        const bye = notiere ? "Vielen Dank, auf Wiederhören!" : "Auf Wiederhören! Ruf gerne jederzeit wieder an.";
        if (notiere) notiere('assistent', bye);
        const byeUrl = await ttsService.generateSpeech(bye, voiceId);
        if (callActive) await endpoint.play(byeUrl);
        break;
      }

      // ============================================
      // THINKING FEEDBACK
      // ============================================

      // Check if call still active before thinking feedback
      if (!callActive) break;

      // Claude schon fragen, während die Floskel läuft
      logger.info('Querying Claude', { callUuid });
      const antwort = Promise.resolve(bereit).then(() => claudeBridge.query(
        transcript,
        // Rückruf: die angerufene Nebenstelle ist jetzt der Anrufer (Rechte und Kennung in bin/ha)
        { callId: callUuid, devicePrompt: devicePrompt, apiUrl: apiUrl, caller: options.callee, strict: !!notiere,
          effort: notiere ? 'low' : undefined,
          kennung: require('./contacts').isOwner(options.callee) ? 'Julian, Ort: Nebenstelle ' + options.callee : undefined }
      ));
      antwort.catch(() => {});   // Fehler kommt beim await unten; hier nur, falls vorher aufgelegt wird

      // 1. Play random thinking phrase
      // Capped at 3s: ElevenLabs occasionally "hallucinates" an oversized
      // clip (10+ seconds) for short filler phrases. Waiting for the full
      // clip in that case would leave the caller in dead air, so we give up
      // waiting after 3s and move on (the clip keeps playing in the background).
      const thinkingPhrase = getRandomThinkingPhrase(deviceConfig && deviceConfig.thinking_phrases);
      logger.info('Playing thinking phrase', { callUuid, phrase: thinkingPhrase });
      const thinkingUrl = await ttsService.generateSpeech(thinkingPhrase, voiceId);
      if (callActive) {
        try {
          await Promise.race([
            endpoint.play(thinkingUrl),
            sleep(3000)
          ]);
        } catch (e) {
          logger.warn('Thinking phrase playback failed', { callUuid, error: e.message });
        }
      }

      if (!callActive) break;

      // 2. Start hold music in background
      let musicPlaying = false;
      if (callActive && !notiere) {
        endpoint.play(HOLD_MUSIC_URL).catch(e => {
          logger.warn('Hold music failed', { callUuid, error: e.message });
        });
        musicPlaying = true;
      }

      // 3. Wait for Claude
      const claudeResponse = await antwort;

      // 4. Stop hold music
      if (musicPlaying && callActive) {
        try {
          await endpoint.api('uuid_break', endpoint.uuid);
        } catch (e) {
          // Ignore - music may have already stopped
        }
      }

      // Check if call ended during Claude processing
      if (!callActive) {
        logger.info('Call ended during Claude processing', { callUuid });
        break;
      }

      logger.info('Claude responded', { callUuid });

      if (notiere && mitschnitt.MARKE_RE.test(claudeResponse)) notiere('system', 'Möchte keine Aufnahme');

      // 5. Extract and play voice line
      const voiceLine = notiere ? auftragSprechtext(claudeResponse) : extractVoiceLine(claudeResponse);
      logger.info('Voice line', { callUuid, voiceLine });

      const responseUrl = await ttsService.generateSpeech(voiceLine, voiceId);
      if (notiere) notiere('assistent', voiceLine);
      if (callActive) await endpoint.play(responseUrl);

      logger.info('Turn complete', { callUuid, turn: turnCount });
      // Nach dem Abschied noch kurz zuhören, ob das Gegenüber widerspricht
      verabschiedet = !!notiere && AUFLEGEN_RE.test(claudeResponse);
    }

    // Max turns reached
    if (turnCount >= maxTurns && callActive) {
      const maxUrl = await ttsService.generateSpeech(
        "Wir haben jetzt schon eine Weile gesprochen. Auf Wiederhören!",
        voiceId
      );
      await endpoint.play(maxUrl);
    }

    logger.info('Conversation loop ended normally', { callUuid, turns: turnCount });

  } catch (error) {
    logger.error('Conversation loop error', {
      callUuid,
      error: error.message,
      stack: error.stack
    });
    if (notiere) notiere('system', 'Abgebrochen: ' + error.message);

    try {
      if (session) session.setCaptureEnabled(false);
      if (callActive) {
        const errUrl = await ttsService.generateSpeech("Entschuldigung, da ist etwas schiefgelaufen.", voiceId);
        await endpoint.play(errUrl);
      }
    } catch (e) {
      // Ignore cleanup errors
    }
  } finally {
    logger.info('Conversation loop cleanup', { callUuid });

    // Remove dialog listener
    dialog.off('destroy', onDialogDestroy);

    // Remove DTMF handler
    if (dtmfHandler) {
      endpoint.off('dtmf', dtmfHandler);
    }

    // Cancel any pending session expectations
    if (audioForkServer.cancelExpectation) {
      audioForkServer.cancelExpectation(callUuid);
    }

    // End Claude session
    try {
      await claudeBridge.endSession(callUuid, apiUrl);
    } catch (e) {
      // Ignore
    }

    // Stop audio fork
    if (forkRunning) {
      try {
        await endpoint.forkAudioStop();
      } catch (e) {
        // Ignore
      }
    }
  }
}

module.exports = {
  runConversationLoop,
  extractVoiceLine,
  auftragSprechtext,
  isGoodbye,
  getRandomThinkingPhrase,
  READY_BEEP_URL,
  GOTIT_BEEP_URL,
  HOLD_MUSIC_URL
};
