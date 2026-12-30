/**
 * SIP Call Handler
 * v13: Dispatches each call to its extension handler (operator, host, claude, placeholder)
 */

const { CallSession } = require('./call-session');
const { runExtension } = require('./extension-handlers');
const extensionConfig = require('./extension-config');

function extractCallerId(req) {
  var from = req.get("From") || "";
  var match = from.match(/sip:([+\d]+)@/);
  if (match) return match[1];
  var numMatch = from.match(/<sip:(\d+)@/);
  if (numMatch) return numMatch[1];
  return "unknown";
}

/**
 * Extract dialed extension from SIP To header
 */
function extractDialedExtension(req) {
  var to = req.get("To") || "";
  var match = to.match(/sip:(\d+)@/);
  if (match) {
    return match[1];
  }
  return null;
}

/**
 * Strip video tracks from SDP (FreeSWITCH doesn't support H.261 and rejects with 488)
 * Keeps only audio tracks to ensure codec negotiation succeeds
 */
function stripVideoFromSdp(sdp) {
  if (!sdp) return sdp;

  const lines = sdp.split('\r\n');
  const result = [];
  let inVideoSection = false;

  for (const line of lines) {
    // Check if we're entering a video media section
    if (line.startsWith('m=video')) {
      inVideoSection = true;
      continue; // Skip the m=video line
    }

    // Check if we're entering a new media section (audio, etc.)
    if (line.startsWith('m=') && !line.startsWith('m=video')) {
      inVideoSection = false;
    }

    // Skip all lines in the video section
    if (inVideoSection) {
      continue;
    }

    result.push(line);
  }

  return result.join('\r\n');
}

/**
 * Caller details the PBX adds to every call to the agents:
 * X-PBX-Caller-Ext / -Person / -Name / -Geraet / -Ort (URL-encoded).
 * @returns {object|null} { ext, person, name, geraet, ort } or null without headers
 */
function extractPbxCaller(req) {
  const get = (h) => {
    const v = req.get(h);
    if (!v) return '';
    try { return decodeURIComponent(String(v).replace(/\+/g, ' ')).trim(); } catch (e) { return String(v).trim(); }
  };
  const info = { ext: get('X-PBX-Caller-Ext'), person: get('X-PBX-Caller-Person'), name: get('X-PBX-Caller-Name'),
    geraet: get('X-PBX-Caller-Geraet'), ort: get('X-PBX-Caller-Ort'),
    // Was der Anrufer in der Sprechpause (nach dem Piep) schon gesagt hat, von der Anlage erkannt
    sprachtext: get('X-PBX-Sprachtext'),
    // Anruf von außen, per PIN angemeldet: "wg" oder Person ("julian")
    extern: get('X-PBX-Extern'),
    // Kommt per Taste aus einem Konferenzraum (Wert = Raum, z. B. "9"): Leute dazuholen, dann zurück
    konferenz: get('X-PBX-Konferenz'),
    // Wohin ✱ zurückführt (Wählnummer, von der Anlage beim Weiterleiten gesetzt)
    zurueck: get('X-PBX-Zurueck'),
    // Vorher gewählte, nicht vergebene Nummer (Anlage leitet ungültige Wahl zur 0 um)
    ungueltig: get('X-PBX-Ungueltig'),
    // Gast-Empfang (704): von der Anlage erkannt? (0|1) und freigegebene Anwesenheit "julian=home;lars=not_home"
    bekannt: get('X-PBX-Bekannt'),
    firma: get('X-PBX-Firma') === '1',
    anwesenheit: get('X-PBX-Anwesenheit'),
    // KI-Empfang (705): gleiche Kennung in allen Runden, Rückkehr ohne Abheben, Begrüßung kam schon von der Anlage
    anrufId: get('X-PBX-Anruf-Id'),
    nichtErreicht: get('X-PBX-Nicht-Erreicht'),
    begruesst: get('X-PBX-Begruesst') === '1',
    // Die Anlage hat in diesem Anruf schon etwas abgespielt (Ansage oder Pause) → nur kurze Pause vor dem ersten Ton
    ton: get('X-PBX-Ton') === '1' };
  if (!Object.values(info).some(Boolean)) return null;
  // Kam über die Sprechpause von Hauptmenü/Menü 7: der Anrufer redet schon
  info.sprechpause = !!info.sprachtext ||
    /^(1|ja|true|talk)$/i.test(get('X-PBX-Sprechpause')) || /sprechpause/i.test(get('X-PBX-Via'));
  return info;
}

/**
 * Handle incoming SIP INVITE
 */
async function handleInvite(req, res, options) {
  const { mediaServer, deviceRegistry } = options;

  const callerId = extractCallerId(req);
  const dialedExt = extractDialedExtension(req);
  const pbxCaller = extractPbxCaller(req);

  // Look up device config using deviceRegistry.get() (works with name OR extension)
  let deviceConfig = null;
  if (deviceRegistry && dialedExt) {
    deviceConfig = deviceRegistry.get(dialedExt);
    if (deviceConfig) {
      console.log('[' + new Date().toISOString() + '] CALL Device matched: ' + deviceConfig.name + ' (ext ' + dialedExt + ')');
    } else if (extensionConfig.exists()) {
      console.log('[' + new Date().toISOString() + '] CALL Unknown extension ' + dialedExt + ', not in phone book');
      deviceConfig = { name: 'Unbekannt', extension: dialedExt, type: 'placeholder',
        message: 'Diese Nebenstelle ist nicht eingerichtet.' };
    } else {
      console.log('[' + new Date().toISOString() + '] CALL Unknown extension ' + dialedExt + ', using default');
      deviceConfig = deviceRegistry.getDefault();
    }
  }

  console.log('[' + new Date().toISOString() + '] CALL Incoming from: ' + callerId + ' to ext: ' + (dialedExt || 'unknown') +
    (pbxCaller ? ' – PBX: ' + JSON.stringify(pbxCaller) : ''));

  try {
    // Strip video from SDP to avoid FreeSWITCH 488 error with unsupported video codecs
    const originalSdp = req.body;
    const audioOnlySdp = stripVideoFromSdp(originalSdp);
    if (originalSdp !== audioOnlySdp) {
      console.log('[' + new Date().toISOString() + '] CALL Stripped video track from SDP');
    }

    const result = await mediaServer.connectCaller(req, res, { remoteSdp: audioOnlySdp });
    const { endpoint, dialog } = result;
    const callUuid = endpoint.uuid;

    console.log('[' + new Date().toISOString() + '] CALL Connected: ' + callUuid);

    dialog.on('destroy', function() {
      console.log('[' + new Date().toISOString() + '] CALL Ended');
      if (endpoint) endpoint.destroy().catch(function() {});
    });

    const call = new CallSession({ endpoint, dialog, callUuid, callerId, pbxCaller, options, device: deviceConfig });
    try {
      await runExtension(call, deviceConfig, options);
    } catch (err) {
      console.error('[' + new Date().toISOString() + '] CALL Handler error:', err.message);
      try { await call.say('Entschuldigung, da ist etwas schiefgelaufen.'); } catch (e) {}
    } finally {
      await call.close();
    }
    return { endpoint: endpoint, dialog: dialog, callerId: callerId, callUuid: callUuid };

  } catch (error) {
    console.error('[' + new Date().toISOString() + '] CALL Error:', error.message);
    try { res.send(500); } catch (e) {}
    throw error;
  }
}

module.exports = {
  handleInvite: handleInvite,
  extractCallerId: extractCallerId,
  extractPbxCaller: extractPbxCaller,
  extractDialedExtension: extractDialedExtension
};
