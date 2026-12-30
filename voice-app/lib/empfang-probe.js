/**
 * Generalprobe für den KI-Empfang ohne die 705: ruft eine Nebenstelle an und spielt Anrufe von außen durch
 * (POST /api/empfang-probe). Köpfe der Anlage und das Durchstellen sind nachgebildet, Gespräch und Notiz sind echt.
 */
const crypto = require('crypto');
const { CallSession, ACTIVE_CALLS } = require('./call-session');
const { handleEmpfang } = require('./empfang');

const SZENARIEN = {
  handwerker: { pbx: { bekannt: '0' }, da: 'home',
    ansage: 'Du bist ein Handwerker, den die Anlage nicht kennt. Mach einen Terminvorschlag und bitte um Rückruf.' },
  romina: { pbx: { bekannt: '1', name: 'Romina' }, da: 'home',
    ansage: 'Du bist Romina, Julian ist zu Hause. Sag, dass du Julian sprechen willst, oder drück die Eins.' },
  weg: { pbx: { bekannt: '1', name: 'Romina' }, da: 'not_home',
    ansage: 'Du bist wieder Romina, aber Julian ist nicht zu Hause. Hinterlass eine Nachricht.' },
  firma: { pbx: { bekannt: '1', firma: true, name: 'Hausverwaltung' }, da: 'home',
    ansage: 'Du bist die Hausverwaltung und stehst als Firma im Telefonbuch. Bitte um einen Rückruf.' },
  dringend: { pbx: { bekannt: '0' }, da: 'nicht_stoeren',
    ansage: 'Du bist eine unbekannte Nachbarin, und im Keller läuft Wasser aus. Julian schläft gerade.' }
};
const KLINGELT = { durch: ['home', 'not_home', 'unknown'], verbinden: ['home'], dringend: ['home', 'unknown'] };

async function probe({ endpoint, dialog, device, namen, options, ansageStimme }) {
  let dran = true;
  let audio = null;   // ein Mithören je Leitung: ein zweites lehnt FreeSWITCH ab (30.12.)
  dialog.on('destroy', () => { dran = false; });
  const ansage = async (text) => { if (dran) await endpoint.play(await options.ttsService.generateSpeech(text, ansageStimme)); };

  for (const [i, name] of namen.entries()) {
    const s = SZENARIEN[name];
    await ansage('Probe ' + (i + 1) + ' von ' + namen.length + '. ' + s.ansage + ' Los gehts.');
    if (dran) await endpoint.play('tone_stream://%(1000,4000,425);loops=2');   // zweimal klingeln wie auf der echten Nummer (Julian 30.12.)
    const pbx = { ...s.pbx, anrufId: 'probe-' + crypto.randomUUID(), ton: true, anwesenheit: s.pbx.bekannt === '1' ? 'julian=' + s.da : '' };
    for (let runde = 1; dran && runde <= 3; runde++) {
      let ziel = null;
      const call = new CallSession({ endpoint, dialog, callUuid: pbx.anrufId + '-' + runde, callerId: '+4976155500', options, device,
        pbxCaller: { ...pbx, nichtErreicht: runde > 1 ? String(runde - 1) : '' } });
      call.audio = audio;
      call.transfer = async (z) => {
        ziel = z;
        if (call.audio) call.audio.emit('cancel', Object.assign(new Error('Probe'), { code: 'NO_SPEECH' }));
      };
      try {
        await handleEmpfang(call, device);
      } finally {
        ACTIVE_CALLS.delete(call);
        await options.claudeBridge.endSession(call.callUuid, device.agent);
        audio = call.audio;
      }
      if (!KLINGELT[ziel]) {
        if (ziel === 'piep') await ansage('Hier käme der Piep.');
        break;
      }
      await ansage(KLINGELT[ziel].includes(s.da) ? 'Jetzt würde es bei Julian klingeln. Wir tun so, als hebt niemand ab.'
        : 'Jetzt hört der Anrufer ein Freizeichen, bei Julian klingelt nichts.');
    }
  }
  await ansage('Das waren alle Proben. Danke.');
}

module.exports = { probe, SZENARIEN };
