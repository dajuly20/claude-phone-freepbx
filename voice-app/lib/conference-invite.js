/**
 * Conference Invite
 * "Mach eine Konferenz mit Lars und Silvan": the operator calls each target
 * (as its own extension), asks "<Name> holt dich in den Konferenzraum – mit der
 * 1 oder ja bist du dabei", and on yes transfers the callee to the conference
 * room by SIP REFER. Invites run in parallel and in the background, so the
 * inviting caller can already be put into the room.
 */

const { initiateOutboundCall } = require('./outbound-handler');
const { CallSession, parseYesNo } = require('./call-session');

const KONFERENZ_RE = /👥\s*KONFERENZ:\s*([0-9*#+][0-9*#+ ,;]*)/i;
const MAX_TARGETS = 5;
const ANSWER_MS = 6000;
const ATTEMPTS = 5;

function log(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

/** "👥 KONFERENZ: 24, 23" → ['24', '23'] (unique, max 5, no 110/112) */
function parseKonferenz(response) {
  const m = String(response || '').match(KONFERENZ_RE);
  if (!m) return null;
  const targets = [];
  for (const t of m[1].split(/[\s,;]+/)) {
    if (!t || targets.includes(t) || t === '110' || t === '112') continue;
    targets.push(t);
  }
  return targets.slice(0, MAX_TARGETS);
}

/**
 * Wait for "1" on the keypad or a spoken yes/no, whatever comes first.
 * @returns {Promise<boolean|null>} true = joins, false = declines, null = no answer
 */
async function askToJoin(call, timeoutMs) {
  const dtmf = new Promise((resolve) => {
    call.enableDtmf((d) => resolve(d === '1' ? true : d === '2' || d === '0' ? false : undefined));
  });
  const speech = call.listen({ timeoutMs, noSpeechMs: timeoutMs })
    .then((t) => (t ? parseYesNo(t) : null))
    .catch(() => null);
  const result = await Promise.race([dtmf, speech]);
  return result === undefined ? null : result;
}

/**
 * Invite one target into the conference room.
 * @returns {Promise<string>} 'dabei' | 'abgelehnt' | 'keine Antwort' | 'nicht erreicht' | 'fehler'
 */
/** Person 2x → Direktnummer 2x0 (kein Menü, keine Ansage, angenommen = abgehoben; schnittstellen.md) */
function directNumber(target) {
  return /^2[2-7]$/.test(String(target)) ? String(target) + '0' : String(target);
}

async function inviteOne(target, { srf, mediaServer, options, device, room, inviter, deps = {} }) {
  const dial = deps.initiateOutboundCall || initiateOutboundCall;
  const Session = deps.CallSession || CallSession;
  let call = null;
  try {
    const { dialog, endpoint } = await dial(srf, mediaServer, {
      to: directNumber(target), message: '', timeoutSeconds: 30, deviceConfig: device
    });
    call = new Session({ endpoint, dialog, callUuid: endpoint.uuid, callerId: target, options, device });
    log('KONFERENZ ' + target + ' angenommen, frage nach');

    const frage = 'Hallo, hier ist die Vermittlung. ' + (inviter || 'Jemand') +
      ' holt dich in den Konferenzraum. Mit der 1 oder „ja“ bist du dabei.';
    // Manche Ziele (Personen 2x) nimmt die Anlage sofort an und lässt erst danach die Telefone klingeln –
    // dann hört der Mensch erst später zu. Deshalb die ganze Frage mehrmals (ca. 45 s lang) wiederholen.
    let antwort = null;
    for (let versuch = 0; versuch < ATTEMPTS && antwort === null && call.active; versuch++) {
      await call.say(versuch === 0 ? frage : 'Hier ist die Vermittlung. ' + (inviter || 'Jemand') +
        ' möchte dich im Konferenzraum. Drück die 1 oder sag ja.');
      antwort = await askToJoin(call, ANSWER_MS);
    }
    if (antwort === true) {
      await call.say('Ich verbinde dich mit dem Konferenzraum.');
      try {
        await call.transfer(room);
      } catch (err) {
        log('KONFERENZ REFER ' + target + ' → ' + room + ' fehlgeschlagen: ' + err.message);
        await call.say('Das Verbinden hat nicht geklappt. Wähl bitte selbst die ' + room + '.');
        return 'fehler';
      }
      log('KONFERENZ ' + target + ' ist im Raum ' + room);
      return 'dabei';
    }
    await call.say(antwort === false ? 'Alles klar, dann nicht. Tschüss!' : 'Ich habe nichts gehört. Tschüss!');
    return antwort === false ? 'abgelehnt' : 'keine Antwort';
  } catch (err) {
    log('KONFERENZ ' + target + ' fehlgeschlagen: ' + err.message);
    return /busy|no_answer|not_found|unavailable|declin|486|480|408|603/i.test(err.message) ? 'nicht erreicht' : 'fehler';
  } finally {
    if (call) await call.close().catch(() => {});
  }
}

/**
 * Invite all targets in parallel; resolves with { target: result } when all are done.
 * @param {object} ctx - { srf, mediaServer, options, device, room = '29', inviter }
 */
async function inviteToConference(targets, ctx) {
  const room = ctx.room || process.env.CONFERENCE_ROOM || '29';   // Konferenzraum seit Hauptmenü neu: 29
  if (!ctx.srf || !ctx.mediaServer) throw new Error('srf/mediaServer fehlen – Einladen nicht möglich');
  log('KONFERENZ lade ein: ' + targets.join(', ') + ' → ' + room + (ctx.inviter ? ' (von ' + ctx.inviter + ')' : ''));
  const results = await Promise.all(targets.map((t) => inviteOne(t, { ...ctx, room })
    .then((r) => [t, r])));
  const summary = Object.fromEntries(results);
  log('KONFERENZ Ergebnis: ' + JSON.stringify(summary));
  return summary;
}

module.exports = { inviteToConference, parseKonferenz, askToJoin, directNumber, KONFERENZ_RE };
