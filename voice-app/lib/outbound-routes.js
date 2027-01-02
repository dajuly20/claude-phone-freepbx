/**
 * Outbound Call API Routes
 * Express routes for initiating and managing outbound calls
 * v3: Added context parameter for structured data to Claude
 * Supports both announce (one-way) and conversation (two-way) modes
 */

const express = require('express');
const router = express.Router();
const logger = require('./logger');
const { OutboundSession, getSession, getAllSessions } = require('./outbound-session');
const { initiateOutboundCall, playMessage, hangupCall } = require('./outbound-handler');
const { runConversationLoop } = require('./conversation-loop');
const auftragsanruf = require('./auftrag');
const entwurf = require('./auftrag-entwurf');
const mitschnitt = require('./mitschnitt');
const { abschliessen } = require('./empfang');
const { normalizeNumber } = require('./contacts');

// Dependencies injected via setupRoutes()
var srf = null;
var mediaServer = null;
var deviceRegistry = null;
var audioForkServer = null;
var whisperClient = null;
var claudeBridge = null;
var ttsService = null;
var wsPort = 3001;

/**
 * Validate phone number format
 */
function isValidPhoneNumber(phoneNumber) {
  if (typeof phoneNumber !== 'string') return false;
  var e164Regex = /^\+[1-9]\d{1,14}$/;
  var dialStringRegex = /^\d{1,15}$/;
  return e164Regex.test(phoneNumber) || dialStringRegex.test(phoneNumber);
}

/**
 * Validate outbound call request
 */
function validateRequest(body) {
  if (!body) {
    return { valid: false, error: 'Request body is required' };
  }

  if (!body.to) {
    return { valid: false, error: 'Field "to" is required' };
  }

  if (!isValidPhoneNumber(body.to)) {
    return { valid: false, error: 'Field "to" must be a valid phone number (e.g. +15551234567 or extension 5755)' };
  }

  if (!body.message) {
    return { valid: false, error: 'Field "message" is required' };
  }

  if (typeof body.message !== 'string' || body.message.trim().length === 0) {
    return { valid: false, error: 'Field "message" must be a non-empty string' };
  }

  if (body.message.length > 1000) {
    return { valid: false, error: 'Field "message" must be 1000 characters or less' };
  }

  if (body.callerId && !isValidPhoneNumber(body.callerId)) {
    return { valid: false, error: 'Field "callerId" must be a valid E.164 phone number if provided' };
  }

  if (body.mode && !['announce', 'conversation', 'auftrag'].includes(body.mode)) {
    return { valid: false, error: 'Field "mode" must be "announce", "conversation" or "auftrag"' };
  }

  if (body.mode === 'auftrag') {
    if (typeof body.auftrag !== 'string' || !body.auftrag.trim() || body.auftrag.length > 3000) {
      return { valid: false, error: 'Field "auftrag" is required for mode "auftrag" (max 3000 characters)' };
    }
    if (typeof body.auftraggeber !== 'string' || !body.auftraggeber.trim() || body.auftraggeber.length > 60) {
      return { valid: false, error: 'Field "auftraggeber" is required for mode "auftrag" (max 60 characters)' };
    }
    if (body.maxMinuten !== undefined && !(Number.isInteger(body.maxMinuten) && body.maxMinuten >= 1 && body.maxMinuten <= 15)) {
      return { valid: false, error: 'Field "maxMinuten" must be an integer between 1 and 15' };
    }
  }

  if (body.device !== undefined && typeof body.device !== 'string') {
    return { valid: false, error: 'Field "device" must be a string (extension number or device name)' };
  }

  // Optional: 'context' validation (string or object)
  if (body.context !== undefined) {
    if (typeof body.context !== 'string' && typeof body.context !== 'object') {
      return { valid: false, error: 'Field "context" must be a string or object' };
    }
  }

  if (body.timeoutSeconds !== undefined) {
    var timeout = Number(body.timeoutSeconds);
    if (!Number.isInteger(timeout) || timeout < 5 || timeout > 120) {
      return { valid: false, error: 'Field "timeoutSeconds" must be an integer between 5 and 120' };
    }
  }

  return { valid: true };
}

/**
 * POST /api/empfang-probe {to, szenarien?} – Generalprobe des KI-Empfangs auf einer internen Nebenstelle (Bearer OUTBOUND_TOKEN)
 */
router.post('/empfang-probe', async function(req, res) {
  if (!auftragsanruf.tokenOk(req)) return res.status(401).json({ success: false, error: 'unauthorized' });
  const { probe, SZENARIEN } = require('./empfang-probe');
  const { to, szenarien: namen = Object.keys(SZENARIEN) } = req.body || {};
  if (!/^[4-6]\d\d$/.test(String(to)) || !Array.isArray(namen) || !namen.length || !namen.every(n => Object.hasOwn(SZENARIEN, n))) {
    return res.status(400).json({ success: false, error: 'validation_failed', message: 'to: Nebenstelle 4xx–6xx, szenarien: ' + Object.keys(SZENARIEN).join(', ') });
  }
  const basis = deviceRegistry && deviceRegistry.get('700');
  if (!basis || !srf || !mediaServer || !audioForkServer) return res.status(503).json({ success: false, error: 'service_unavailable' });
  res.json({ success: true, status: 'queued', szenarien: namen });

  let leitung = null;
  try {
    leitung = await initiateOutboundCall(srf, mediaServer, { to: String(to), deviceConfig: { ...basis, name: 'KI-Empfang Probe' } });
    await probe({ endpoint: leitung.endpoint, dialog: leitung.dialog, namen, ansageStimme: basis.voiceId,
      device: { name: 'KI-Empfang', type: 'empfang', probe: true, extension: '705', person: 'Julian', person_voll: 'Julian Wiche', agent: 'http://127.0.0.1:3404', voiceId: auftragsanruf.STIMME },
      options: { audioForkServer, whisperClient, claudeBridge, ttsService, wsPort } });
  } catch (err) {
    logger.error('Empfang-Probe failed', { to, error: err.message });
  } finally {
    if (leitung) await hangupCall(leitung.dialog, leitung.endpoint, leitung.callId);
  }
});

/**
 * POST /api/outbound-call
 * Initiate an outbound call
 *
 * Body parameters:
 *   - to: Phone number (required)
 *   - message: Initial message to play (required) - what the device SAYS
 *   - context: Background data for Claude (optional) - what the device KNOWS
 *   - mode: 'announce', 'conversation' or 'auftrag' (default: announce)
 *   - auftrag, auftraggeber, maxMinuten (default 5): only for mode 'auftrag', needs Bearer OUTBOUND_TOKEN
 *   - device: Device extension or name for voice/personality (optional)
 *   - callerId: Caller ID (optional)
 *   - timeoutSeconds: Ring timeout (optional, default: 30)
 */
router.post('/outbound-call', (req, res) => anrufen(req, res, null));

/** POST /api/auftrag/entwurf {text} – Julians Telegram-Text → Entwurf oder Rückfrage, wählt nicht */
router.post('/auftrag/entwurf', async function(req, res) {
  if (!entwurf.zugangOk(req)) return res.status(401).json({ ok: false, grund: 'zugang' });
  const text = req.body && req.body.text;
  if (typeof text !== 'string' || !text.trim() || text.length > 2000) return res.status(400).json({ ok: false, grund: 'format' });
  if (!claudeBridge) return res.status(503).json({ ok: false, grund: 'nicht bereit' });
  try {
    res.json(await entwurf.entwerfen(text, claudeBridge));
  } catch (err) {
    logger.error('Auftrag-Entwurf failed', { error: err.message });
    res.status(502).json({ ok: false, grund: 'ki' });
  }
});

/** POST /api/auftrag/start {id} – nach Julians Knopf „Anrufen“: wählt genau den gezeigten Entwurf, einmal */
router.post('/auftrag/start', async function(req, res) {
  if (!entwurf.zugangOk(req)) return res.status(401).json({ ok: false, grund: 'zugang' });
  const e = entwurf.einloesen(req.body && req.body.id);
  if (!e) return res.status(410).json({ ok: false, grund: 'abgelaufen' });
  req.body = { to: e.nummer, mode: 'auftrag', auftraggeber: 'Julian Wiche', auftrag: e.auftrag, message: e.anliegen };
  const json = res.json.bind(res);
  res.json = (d) => json(d.success ? { ok: true } : { ok: false, grund: d.error });
  await anrufen(req, res, e);
});

const NICHT_ERREICHT = { busy: 'Besetzt.', no_answer: 'Niemand hat abgenommen.', not_found: 'Die Nummer gibt es nicht.' };

/** e = eingelöster Telegram-Entwurf: Zugang schon geprüft, Ergebnis geht immer als Notiz an Julian */
async function anrufen(req, res, e) {
  var startTime = Date.now();

  try {
    // Validate request
    var validation = validateRequest(req.body);
    if (!validation.valid) {
      logger.warn('Invalid outbound call request', {
        error: validation.error,
        body: req.body
      });

      return res.status(400).json({
        success: false,
        error: 'validation_failed',
        message: validation.error
      });
    }

    var sperre = auftragsanruf.gesperrt(req.body.to);
    if (sperre) {
      logger.warn('Outbound number blocked', { to: req.body.to, reason: sperre });
      return res.status(403).json({ success: false, error: 'number_blocked', message: sperre });
    }

    if (req.body.mode === 'auftrag' && !e && !auftragsanruf.tokenOk(req)) {
      return res.status(401).json({ success: false, error: 'unauthorized', message: 'mode "auftrag" needs the OUTBOUND_TOKEN' });
    }

    // Extract parameters
    var to = req.body.to;
    var message = req.body.message;
    var context = req.body.context || null;  // NEW: structured context for Claude
    var mode = req.body.mode || 'announce';
    var deviceParam = req.body.device;
    var callerId = req.body.callerId;
    var timeoutSeconds = req.body.timeoutSeconds || 30;
    var webhookUrl = req.body.webhookUrl;

    // Look up device configuration
    var deviceConfig = null;
    if (deviceParam && deviceRegistry) {
      // Use get() which tries extension first, then name (case-insensitive)
      deviceConfig = deviceRegistry.get(deviceParam);

      if (deviceConfig) {
        logger.info('Device found for outbound call', {
          device: deviceConfig.name,
          extension: deviceConfig.extension,
          voiceId: deviceConfig.voiceId || 'default'
        });
      } else {
        logger.warn('Device not found, using default', { requested: deviceParam });
      }
    }

    // Die Anlage nimmt nur Anrufe der 700 nach außen auf; sonst auch keinen Mitschnitt ansagen
    var nummer = normalizeNumber(String(to));
    var mitschneiden = false;
    if (mode === 'auftrag') {
      var basis = deviceConfig || (deviceRegistry && deviceRegistry.get('700'));
      if (!basis) {
        return res.status(503).json({ success: false, error: 'service_unavailable', message: 'No extension to call from' });
      }
      var auftraggeber = req.body.auftraggeber.trim();
      mitschneiden = mitschnitt.an() && basis.extension === '700' && nummer.startsWith('+');
      deviceConfig = auftragsanruf.geraet(basis, { auftraggeber: auftraggeber, auftrag: req.body.auftrag, anliegen: message, aufnahme: mitschneiden });
      message = auftragsanruf.eroeffnung(auftraggeber, message, mitschneiden);
    }

    // Check if infrastructure is available
    if (!srf || !mediaServer) {
      logger.error('Infrastructure not ready', {
        srf: !!srf,
        mediaServer: !!mediaServer
      });

      return res.status(503).json({
        success: false,
        error: 'service_unavailable',
        message: 'Voice infrastructure is not ready'
      });
    }

    // For conversation mode, check additional dependencies
    if (mode !== 'announce') {
      if (!audioForkServer || !whisperClient || !claudeBridge || !ttsService) {
        logger.error('Conversation mode dependencies not ready', {
          audioForkServer: !!audioForkServer,
          whisperClient: !!whisperClient,
          claudeBridge: !!claudeBridge,
          ttsService: !!ttsService
        });

        return res.status(503).json({
          success: false,
          error: 'service_unavailable',
          message: 'Conversation mode dependencies not ready'
        });
      }
    }

    // Create session
    var session = new OutboundSession(null, {
      to: to,
      message: message,
      mode: mode,
      callerId: callerId,
      webhookUrl: webhookUrl,
      device: deviceConfig ? deviceConfig.name : null
    });

    var callId = session.callId;

    logger.info('Processing outbound call request', {
      callId: callId,
      to: to,
      mode: mode,
      device: deviceConfig ? deviceConfig.name : 'default',
      messageLength: message.length,
      hasContext: !!context
    });

    // Return immediately with callId
    res.json({
      success: true,
      callId: callId,
      status: 'queued',
      message: 'Call initiated',
      device: deviceConfig ? deviceConfig.name : null
    });

    // Continue asynchronously
    (async function() {
      var zeitlimit = null;
      var aufnahme = null;   // Auftragsanruf mit Mitschnitt oder aus Telegram: Stand für Notiz und Ton (empfang.js)
      const stand = (mehr) => ({ id: callId, aufnahmeId: callId, aus: true, hinweis: false, abgelehnt: false, person: req.body.auftraggeber.trim(),
        beginn: new Date(), ergebnis: 'notiz', dringend: false, nummer: nummer, name: e ? e.name : '', bekannt: false, ...mehr });
      try {
        session.transition('DIALING');

        var result = await initiateOutboundCall(srf, mediaServer, {
          to: to,
          message: message,
          callerId: callerId,
          timeoutSeconds: timeoutSeconds,
          aufnahmeId: mitschneiden ? callId : null,
          deviceConfig: deviceConfig  // Pass device for From header display name
        });

        var dialog = result.dialog;
        var endpoint = result.endpoint;

        session.setDialog(dialog);
        session.setEndpoint(endpoint);
        session.transition('PLAYING');

        var bereit = null;
        if (mode === 'auftrag') {
          bereit = claudeBridge.query(auftragsanruf.VORBEREITUNG, { callId: callId, devicePrompt: deviceConfig.prompt,
            apiUrl: deviceConfig.agent, caller: to, strict: true, effort: 'low' })
            .catch(function(err) { logger.warn('Vorbereitung fehlgeschlagen', { callId: callId, error: err.message }); });
          session.notiere('assistent', message);
          zeitlimit = setTimeout(function() {
            session.transition('COMPLETED', 'zeitlimit');
            session.hangup().catch(function(err) { logger.warn('Hangup at time limit failed', { callId: callId, error: err.message }); });
          }, (req.body.maxMinuten || 5) * 60000);
        }

        // Play the initial message with device voice
        var voiceId = (deviceConfig && deviceConfig.voiceId) ? deviceConfig.voiceId : null;
        await playMessage(endpoint, message, { voiceId: voiceId });
        if (mitschneiden) {
          aufnahme = stand({ hinweis: true });
          aufnahme.aufgenommen = await mitschnitt.signal(dialog, true);
        } else if (e) aufnahme = stand();

        if (mode === 'announce') {
          await hangupCall(dialog, endpoint, callId);
          session.transition('COMPLETED', 'announce_complete');

        } else {
          logger.info('Entering conversation mode', {
            callId: callId,
            device: deviceConfig ? deviceConfig.name : 'default',
            hasContext: !!context
          });
          session.transition('CONVERSING');

          try {
            await runConversationLoop(endpoint, dialog, callId, {
              audioForkServer: audioForkServer,
              whisperClient: whisperClient,
              claudeBridge: claudeBridge,
              ttsService: ttsService,
              wsPort: wsPort,
              deviceConfig: deviceConfig,
              callee: to,                 // wer angerufen wird (Fräulein: Wissens-Dienst nach Person, 23.12.)
              initialContext: message,
              context: context,           // NEW: pass structured context
              skipGreeting: true,
              bereit: bereit,
              notiere: mode !== 'auftrag' ? null : function(wer, text) {
                session.notiere(wer, text);
                if (aufnahme && aufnahme.hinweis && !aufnahme.abgelehnt && (wer === 'gegenüber' ? mitschnitt.widerspruch(text) : text === 'Möchte keine Aufnahme')) {
                  aufnahme.abgelehnt = true;
                  mitschnitt.signal(dialog, false);
                }
              },
              maxTurns: mode === 'auftrag' ? 40 : 20
            });

            await hangupCall(dialog, endpoint, callId);
            session.transition('COMPLETED', 'conversation_complete');

          } catch (convError) {
            logger.error('Conversation loop error', {
              callId: callId,
              error: convError.message
            });
            await hangupCall(dialog, endpoint, callId);
            session.transition('COMPLETED', 'conversation_error');
          }
        }

      } catch (error) {
        logger.error('Outbound call failed', {
          callId: callId,
          error: error.message,
          elapsed: Date.now() - startTime
        });

        var reason = 'error';
        if (error.message === 'busy') reason = 'busy';
        else if (error.message === 'no_answer') reason = 'no_answer';
        else if (error.message === 'not_found') reason = 'not_found';
        else if (error.message === 'service_unavailable') reason = 'service_unavailable';

        // beendete Anrufe (Zeitlimit, Gegenüber legt in die Begrüßung auf) bleiben beendet
        if (session.state !== 'COMPLETED') session.transition('FAILED', reason);
      } finally {
        clearTimeout(zeitlimit);
        if (e && !aufnahme) {
          aufnahme = stand(session.state === 'COMPLETED' ? { grund: 'Hat gleich wieder aufgelegt.' }
            : { ergebnis: 'nicht_erreicht', grund: NICHT_ERREICHT[session.reason] || 'Der Anruf ist technisch fehlgeschlagen.' });
        }
        if (aufnahme) {
          aufnahme.ende = new Date();
          aufnahme.verlauf = session.protokoll.filter(function(p) { return p.wer !== 'system'; })
            .map(function(p) { return { wer: p.wer === 'gegenüber' ? 'anrufer' : 'ki', text: p.text, zeit: p.zeit }; });
          await abschliessen(null, aufnahme, claudeBridge, deviceConfig.agent, false);
        }
      }
    })();

  } catch (error) {
    logger.error('Outbound call endpoint error', {
      error: error.message,
      stack: error.stack
    });

    res.status(500).json({
      success: false,
      error: 'internal_error',
      message: 'An internal error occurred'
    });
  }
}

/**
 * GET /api/call/:callId
 */
router.get('/call/:callId', function(req, res) {
  var callId = req.params.callId;
  var session = getSession(callId);

  if (!session) {
    return res.status(404).json({
      success: false,
      error: 'not_found',
      message: 'Call not found or expired'
    });
  }

  var data = session.getInfo();
  if (session.mode === 'auftrag' && auftragsanruf.tokenOk(req)) data.protokoll = session.protokoll;

  res.json({
    success: true,
    data: data
  });
});

/**
 * GET /api/calls
 */
router.get('/calls', function(req, res) {
  var sessions = getAllSessions();

  res.json({
    success: true,
    count: sessions.length,
    calls: sessions.map(function(s) { return s.getInfo(); })
  });
});

/**
 * POST /api/call/:callId/hangup
 */
router.post('/call/:callId/hangup', async function(req, res) {
  var callId = req.params.callId;
  var session = getSession(callId);

  if (!session) {
    return res.status(404).json({
      success: false,
      error: 'not_found',
      message: 'Call not found or expired'
    });
  }

  if (session.state === 'COMPLETED' || session.state === 'FAILED') {
    return res.status(400).json({
      success: false,
      error: 'already_ended',
      message: 'Call has already ended'
    });
  }

  try {
    await session.hangup();

    res.json({
      success: true,
      message: 'Call hangup initiated',
      callId: callId
    });
  } catch (error) {
    logger.error('Failed to hangup call', {
      callId: callId,
      error: error.message
    });

    res.status(500).json({
      success: false,
      error: 'hangup_failed',
      message: error.message
    });
  }
});

/**
 * Setup routes with dependencies
 */
function setupRoutes(deps) {
  srf = deps.srf;
  mediaServer = deps.mediaServer;
  deviceRegistry = deps.deviceRegistry || null;
  audioForkServer = deps.audioForkServer || null;
  whisperClient = deps.whisperClient || null;
  claudeBridge = deps.claudeBridge || null;
  ttsService = deps.ttsService || null;
  wsPort = deps.wsPort || 3001;

  var conversationReady = !!(audioForkServer && whisperClient && claudeBridge && ttsService);

  logger.info('Outbound routes initialized', {
    srf: !!srf,
    mediaServer: !!mediaServer,
    deviceRegistry: !!deviceRegistry,
    conversationMode: conversationReady ? 'enabled' : 'disabled'
  });
}

module.exports = {
  router: router,
  setupRoutes: setupRoutes
};
