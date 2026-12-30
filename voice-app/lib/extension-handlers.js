/**
 * Extension Handlers
 * One call flow per extension type (see extension-config.js).
 */

const axios = require('axios');
const hostControl = require('./host-control');
const pbxDirectory = require('./pbx-directory');
const recentTargets = require('./recent-targets');
const { inviteToConference, parseKonferenz } = require('./conference-invite');
const guest = require('./guest');
const contacts = require('./contacts');
const { parseYesNo, sleep } = require('./call-session');

const TRANSFER_RE = /🔀\s*TRANSFER:\s*\*?\*?\s*([0-9*#+]+)/i;
const HANGUP_RE = /📴\s*AUFLEGEN/i;
const HELLIGKEIT_RE = /💡\s*HELLIGKEIT/i;   // 703: eben genau ein dimmbares Licht geschaltet
const VORTRAG_RE = /📜\s*VORTRAG:\s*([a-z0-9_-]+)/i;
const RECHNER_RE = /💻\s*RECHNER/i;
const MENU_RE = /📋\s*MEN(Ü|UE)/i;   // Anrufer will ins Tastenmenü (Julian 22.12.)
const RECHNER_TARGETS = ['701', '13', '013'];   // nie per REFER (Anlage lässt 701 nur für Julian zu)   // Fräulein gibt an Claudia weiter (0 und 1 zusammengelegt)

// Raute/Stern in Gesprächen mit 700–703: # = Bug/Wunsch aufsprechen (Anlage), ✱ = zurück ins Hauptmenü
// (bei 703 ins Menü 7). Je Nebenstelle: star_hash: false/true, bug_target, star_target.
const BUG_TARGET = '0#';   // nicht 82: die wird mit der neuen 8 zur Einkaufsliste
// Wählnummer des Hauptmenüs der Anlage (seit 03.12.: 0 = Fräulein mit Hauptmenü; .env MAIN_MENU_NUMBER)
const MAIN_MENU = () => String(process.env.MAIN_MENU_NUMBER || '0');
const STAR_HASH_EXTS = ['700', '701', '702', '703'];

const HANGUP = 'AUFLEGEN';   // ✱-Ziel „einfach auflegen“ (aus der Konferenz: die Anlage holt den Anrufer zurück)

/**
 * Tasten # und ✱ für 700–703. ✱ führt dorthin zurück, wo man herkam:
 * X-PBX-Zurueck (von der Anlage), aus der Konferenz (X-PBX-Konferenz) = auflegen,
 * sonst Hauptmenü 1 (703: Menü 7). Ohne call nur die festen Werte.
 */
function starHashMap(device, call) {
  const ext = String(device.extension);
  if (device.star_hash === false || (!device.star_hash && !STAR_HASH_EXTS.includes(ext))) return {};
  const pbx = (call && call.pbxCaller) || {};
  const valid = (v) => /^[0-9*#]+$/.test(v || '');
  const star = valid(pbx.konferenz) ? HANGUP
    : valid(pbx.zurueck) ? pbx.zurueck
      : String(device.star_target || (ext === '703' ? '7' : MAIN_MENU()));
  return { '#': String(device.bug_target || BUG_TARGET), '*': star };
}

/** Keys → immediate REFER (outside the operator, which has its own key map) */
function enableKeyTransfers(call, map, label) {
  if (!Object.keys(map).length) return;
  let busy = false;
  call.enableDtmf(async function(digit) {
    if (call.taste && call.taste(digit)) return;
    const target = map[digit];
    if (!target || busy || call.handedOff) return;
    if (digit === '#' && call.rauteFertig && call.rauteFertig()) return;   // „ich bin fertig“, kein Bug/Wunsch
    busy = true;
    call.handedOff = true;
    await call.breakPlayback();
    log(label + ' Taste ' + digit + ' -> ' + target);
    if (target === HANGUP) { await call.close(); return; }
    try {
      await call.transfer(target);
    } catch (err) {
      log('TRANSFER failed: ' + err.message);
      busy = false;
      call.handedOff = false;
      await call.say('Durchstellen klappt gerade nicht – wähl bitte selbst die ' + spokenDigits(target) + '.');
    }
  });
}
const OPERATOR_SILENCE_MS = 4000; // caller silent after greeting → main menu
const OPERATOR_REVEAL_MS = 10000;  // still silent after the menu → the Lord loses his patience
const HOST_POLL_MS = 5000;
const HOST_STATUS_EVERY_MS = 30000;

/** ['24','23'] → "Lars und Silvan" (Namen aus dem Telefonbuch der Anlage, sonst die Nummer) */
function konferenzNamen(targets, pbx) {
  const ziele = (pbx && pbx.ziele) || [];
  const namen = targets.map((t) => {
    const z = ziele.find((x) => String(x.nummer) === String(t));
    return z && z.name ? z.name : 'die ' + spokenDigits(t);
  });
  return namen.length > 1 ? namen.slice(0, -1).join(', ') + ' und ' + namen[namen.length - 1] : namen[0];
}

function log(msg) {
  console.log('[' + new Date().toISOString() + '] ' + msg);
}

// What the caller hears when an agent's /health is not ok
const AGENT_DOWN_TEXT = {
  missing: 'ist gerade nicht verfügbar: Für Claude ist kein Zugang eingerichtet.',
  invalid: 'ist gerade nicht verfügbar: Der Claude-Zugang wird abgelehnt. Bitte den API-Key prüfen.',
  unreachable: 'ist gerade nicht verfügbar: Anthropic ist nicht erreichbar.',
  down: 'ist gerade nicht verfügbar: Der Claude-Container antwortet nicht.'
};

/**
 * Check an agent before greeting the caller, so a broken Claude access
 * gives a clear announcement instead of silence or a generic error.
 * @returns {Promise<boolean>} true if the agent is usable
 */
async function agentReady(call, device) {
  let state;
  try {
    await axios.get(device.agent + '/health', { timeout: 10000 });
    return true;
  } catch (err) {
    state = (err.response && err.response.data && err.response.data.claude_auth) || 'down';
    log('AGENT ' + device.agent + ' not ready: ' + state +
      (err.response && err.response.data ? ' – ' + err.response.data.detail : ' – ' + err.message));
  }
  await call.say(device.name + ' ' + (AGENT_DOWN_TEXT[state] || AGENT_DOWN_TEXT.down));
  return false;
}

/**
 * Who is calling? Julian (OWNER_CALLER_IDS), an internal extension, or an
 * external caller – the latter identified by name from Julian's address book.
 * @returns {{line: string, owner: boolean, name: string}}
 */
function identifyCaller(callerId, pbxCaller) {
  const id = callerId && callerId !== 'unknown' ? String(callerId) : '';
  const ownerPerson = (process.env.OWNER_PERSON || 'julian').toLowerCase();
  // Von außen mit PIN (X-PBX-Extern: wg|<person>): darf alles wie intern, Julians PIN wie Julian
  if (pbxCaller && pbxCaller.extern) {
    const who = pbxCaller.extern.toLowerCase();
    const person = who === 'wg' ? '' : who;
    const name = person
      ? (pbxCaller.name && !/^extern$/i.test(pbxCaller.name) ? pbxCaller.name : person[0].toUpperCase() + person.slice(1))
      : '';
    return { owner: person === ownerPerson, name, extern: true, sprechpause: !!pbxCaller.sprechpause,
      line: '[ANRUFER] von außen' + (id ? ', Nummer ' + id : '') + ', per PIN an der Telefonanlage angemeldet als ' +
        (person ? name : 'WG-Mitglied (Person unbekannt)') + '. Darf alles wie ein interner Anrufer.' };
  }
  // Aus St. Georgen über die Leitung fritz-stg (seit 05.12.): Ernst/Renate oder unbekannt, wie intern verbinden
  if (pbxCaller && /georgen/i.test(pbxCaller.ort || '')) {
    const person = (pbxCaller.person || '').toLowerCase();
    const name = person ? (pbxCaller.name && !/georgen/i.test(pbxCaller.name) ? pbxCaller.name
      : person[0].toUpperCase() + person.slice(1)) : '';
    // Snom 503 bei Ernst und Renate (24.12.): Nebenstelle der Anlage, also zurückrufbar; meist ohne Person
    if (/^\d+$/.test(pbxCaller.ext || '')) {
      const wer = name || (/georgen|^nebenstelle\b/i.test(pbxCaller.name || '') ? '' : pbxCaller.name) || 'Ernst oder Renate';
      return { owner: false, name: wer, stg: true, stgSnom: true, extension: pbxCaller.ext, sprechpause: !!pbxCaller.sprechpause,
        line: '[ANRUFER] aus St. Georgen, Nebenstelle ' + pbxCaller.ext + ' – ' + wer + ' (Julians Eltern). ' +
          'Behandle den Anruf wie einen internen: in die WG durchstellen ist erlaubt, Rückruf auf die ' + pbxCaller.ext + ' geht. ' +
          'Duze, sei freundlich und geduldig, keine Frechheiten und kein Grummeln. ' +
          'Fragen zu Haus und Geräten ohne Ortsangabe meinen St. Georgen (Home-Assistant-Bereich „eltern“), nicht die WG.' };
    }
    return { owner: false, name, stg: true, extension: pbxCaller.ext || id, sprechpause: !!pbxCaller.sprechpause,
      line: '[ANRUFER] aus St. Georgen (Leitung fritz-stg), ' + (name || 'Person unbekannt') +
        '. Behandle den Anruf wie einen internen: in die WG durchstellen ist erlaubt. ' +
        'Die Rufnummer ' + (pbxCaller.ext || id || 'stg…') + ' ist nicht zurückrufbar – ' +
        'nach St. Georgen geht es über 260 (Ernst), 270 (Renate) oder 310.' };
  }
  // Internal call with details from the PBX (X-PBX-Caller-* headers)
  if (pbxCaller && (pbxCaller.ext || pbxCaller.person || pbxCaller.ort)) {
    const ext = pbxCaller.ext || id;
    const owner = (pbxCaller.person && pbxCaller.person.toLowerCase() === ownerPerson) || contacts.isOwner(ext);
    const name = pbxCaller.person ? (pbxCaller.name || pbxCaller.person) : '';
    const details = [name || 'Gemeinschaftstelefon', pbxCaller.geraet && 'Gerät: ' + pbxCaller.geraet,
      pbxCaller.ort && 'Ort: ' + pbxCaller.ort].filter(Boolean).join(', ');
    // Ohne Person ist der Anzeigename der Raum ("Wohnzimmer") oder "Nebenstelle 403"
    const room = !pbxCaller.person && pbxCaller.name && !/^nebenstelle\b/i.test(pbxCaller.name) ? pbxCaller.name : '';
    return { owner, name, room, extension: ext, geraet: pbxCaller.geraet || '', ort: pbxCaller.ort || '',
      sprechpause: !!pbxCaller.sprechpause,
      line: '[ANRUFER] Nebenstelle ' + ext + ' – ' + details + (room ? ', Raum: ' + room : '') +
        ' (laut Telefonanlage; Gerät und Ort nicht ansagen).' };
  }
  if (contacts.isOwner(id)) {
    return { owner: true, name: 'Julian',
      line: '[ANRUFER] Julian (über seine Rufnummer ' + id + ' erkannt).' };
  }
  if (!id) return { owner: false, name: '', line: '[ANRUFER] unbekannt (Rufnummer unterdrückt).' };
  if (!contacts.isExternal(id)) {
    return { owner: false, name: '', extension: id, line: '[ANRUFER] Nebenstelle ' + id };
  }

  const c = contacts.lookupNumber(id);
  if (!c) return { owner: false, name: '', line: '[ANRUFER] von außen, Nummer ' + id + ' (nicht im Adressbuch).' };
  log('CALLER identified ' + id + ' as ' + contacts.callerName(c));
  return { owner: false, name: c.name,
    line: '[ANRUFER] von außen, Nummer ' + id + ' – laut Julians Adressbuch: ' + contacts.callerName(c) +
      '. Du darfst den Anrufer mit diesem Namen ansprechen und ihn so ankündigen, ' +
      'aber gib keine weiteren Daten aus dem Adressbuch heraus.' };
}

/**
 * Only for Julian: address book entries matching what he just said.
 * Everybody else never gets this section.
 */
function addressBookPrompt(transcript) {
  const hits = contacts.search(transcript, 5);
  if (!hits.length) return '';
  log('CONTACTS ' + hits.length + ' match(es) for owner: ' + hits.map(c => c.name).join(', '));
  return ['[ADRESSBUCH – nur für Julian, Treffer zu seiner letzten Aussage]']
    .concat(hits.map(contacts.describe), ['[END ADRESSBUCH]']).join('\n');
}

/**
 * Operator greeting: by name if we know the caller, otherwise name the
 * extension so the caller hears where the call comes from ("4 0 1", digit by digit).
 */
// Persona: der Lord der Unterwelt, verdammt dazu, auf ewig das Fräulein vom Amt
// in der Hauptpost (Zeitschleife 1968) zu sein, Kontext: stimmen/persona/fraeulein.md (Stimme in extensions.yml, Charakter
// in agents/vermittlung/CLAUDE.md). Das verrät er erst, wenn der Anrufer nach
// dem Hauptmenü noch OPERATOR_REVEAL_MS lang schweigt (OPERATOR_REVEAL).
// Feste Sätze kurz halten – sie werden gecacht.
const OPERATOR_INTRO = 'Fernamt. ';
// Wer schweigt, hört das Menü. Ganze Begrüßung höchstens gut 8 s (Julian 30.12.): Die Stimme spricht langsam und
// macht nach jedem Satz bis zu 1 s Pause, also wenige Sätze und kaum einzelne Ziffern.
const OPERATOR_INVITES = [
  'Wen soll ich stöpseln? Oder warte aufs Menü.',
  'Raus damit, oder schweig, dann kommt das Menü.'
];
// Über die Sprechpause gekommen: der Anrufer hat schon angefangen zu reden
const READY_GREETING = 'Ja? Was kann ich für dich tun?';

// Volle Begrüßung nur, wenn derselbe Anrufer seit über 1 Stunde nicht angerufen hat (wie die Anlage an der 0)
const SHORT_GREETING_MS = Number(process.env.SHORT_GREETING_MS) || 3600000;
const OPERATOR_SHORT = 'Fernamt. Wen soll ich stöpseln?';
const lastCallAt = new Map();

/** true, wenn dieser Anrufer innerhalb der letzten Stunde schon angerufen hat; merkt sich den Anruf */
function calledRecently(caller, callerId, now = Date.now()) {
  const key = String(caller.extension || callerId || caller.name || '');
  if (!key || key === 'unknown') return false;
  const last = lastCallAt.get(key);
  lastCallAt.set(key, now);
  return last !== undefined && now - last < SHORT_GREETING_MS;
}

function operatorGreeting(caller, opts = {}) {
  if (caller.sprechpause) return READY_GREETING;
  if (caller.stgSnom) return (opts.short ? '' : OPERATOR_INTRO) + 'Hallo ' + caller.name + '! Wen soll ich stöpseln?';
  // St. Georgen: „Ach, Ernst …“ – auch beim erneuten Anruf persönlich, nur kürzer
  if (caller.stg) {
    const hallo = caller.name ? 'Ach, ' + caller.name + '! ' : 'Ach, St. Georgen! ';
    return opts.short ? hallo + 'Wen soll ich stöpseln?'
      : OPERATOR_INTRO + hallo + 'Schön, dass du aus St. Georgen anrufst. Wen soll ich stöpseln?';
  }
  if (opts.short) return OPERATOR_SHORT;
  const einladung = OPERATOR_INVITES[Math.floor(Math.random() * OPERATOR_INVITES.length)];
  // Nur wer anruft (Person), nicht Gerät/Ort. Ohne Person: Raum, sonst Nebenstelle, und Hinweis auf die 91
  if (caller.name) return OPERATOR_INTRO + 'Hallo ' + caller.name + '. ' + einladung;
  if (caller.extern) return OPERATOR_INTRO + 'Hallo da draußen. ' + einladung;
  if (caller.extension) {
    return OPERATOR_INTRO + (caller.room
      ? 'Hallo, ' + caller.room + '. Deinen Namen trägt die 9 1 ein. Wen soll ich stöpseln?'
      : 'Nebenstelle ' + spokenDigits(caller.extension) + ', wen soll ich stöpseln? Deinen Namen trägt die 9 1 ein.');
  }
  return OPERATOR_INTRO + einladung;
}

/** "228" → "2 2 8", "*1" → "Stern 1" – numbers to dial, read digit by digit */
function spokenDigits(nummer) {
  return String(nummer).split('').map(c => (c === '*' ? 'Stern' : c === '#' ? 'Raute' : c)).join(' ');
}

// Timer (83…) und Weckruf (84…) klingeln am wählenden Telefon, die Anlage nimmt sie nur von 4xx–6xx an (28.12.)
function weckerGesperrt(target, caller) {
  return /^8[34]/.test(target) && !/^[4-6]\d\d$/.test((caller && caller.extension) || '');
}

// 830/840 löschen auf der Anlage; unsere eigenen Rückrufe (z. B. Timer nach dem Auflegen) bleiben stehen
function offenerRueckruf(target, ext) {
  if (!/^8[34]0$/.test(target)) return '';
  const w = [...require('./callback-watch').watches.values()].filter(x => x.to === ext && x.due).sort((a, b) => a.due - b.due)[0];
  if (!w) return '';
  const um = new Date(w.due).toLocaleTimeString('de-DE', { timeZone: 'Europe/Berlin', hour: 'numeric', minute: '2-digit' });
  return 'Achtung, um ' + um + ' Uhr ruf ich dich trotzdem noch an, den Rückruf löscht das nicht.';
}

/**
 * Julian 15.12. (allgemeine Regel): Stellt das Fräulein per Sprache durch, nennt sie die Durchwahl, z. B.
 * „Ich verbinde dich mit 2 2, Julian.“ Steht die Nummer nicht schon im Satz, wird „Die Durchwahl ist 2 2.“
 * angehängt. Nicht bei Notruf, Hauptmenü (0) und Nummern nach außen.
 */
function withDurchwahl(response, line) {
  const text = String(response || '');
  const m = text.match(TRANSFER_RE);
  const nummer = m ? m[1] : RECHNER_RE.test(text) ? '013' : null;
  if (!nummer || !line) return line;
  if (['0', '110', '112'].includes(nummer) || nummer.replace(/^\*+/, '').length > 4) return line;
  const ohneLeer = line.replace(/[\s.,]/g, '');
  if (ohneLeer.includes(nummer)) return line;
  const satz = line.trim().replace(/[\s,;:–-]+$/, '');
  return (/[.!?]$/.test(satz) ? satz : satz + '.') + ' Die Durchwahl ist ' + spokenDigits(nummer) + '.';
}

// „Menü“ im Gespräch → kurz ansagen (macht der Agent), dann per REFER ins Tastenmenü (Julian 22.12.).
// Ziele legt freepbx fest (schnittstellen.md); bis dahin .env MENU_TARGET_MAIN / MENU_TARGET_HA bzw. die alten Werte.
const MENU_HINT = '[MENÜ] Fragt der Anrufer nach dem Menü der Telefonanlage („Menü“, „zurück zum Menü“, ' +
  '„was kann ich wählen“, oder nur „Null“), sag nur kurz „Ich geb dir das Menü.“ und schreib eine eigene Zeile 📋 MENÜ. ' +
  'Lies das Menü nicht selbst vor. Andere Bedeutungen (Speisekarte, Menü in einem Programm) sind nicht gemeint.';

/** Wohin „Menü“ führt – null: gar nicht (Gast-Empfang 704 nie ins interne Menü) */
function menuTarget(device) {
  if (!device || device.type === 'guest' || device.type === 'empfang' || device.menu_target === false) return null;
  if (device.menu_target) return String(device.menu_target);
  const ext = String(device.extension || '');
  if (ext === '703') return process.env.MENU_TARGET_HA || '7';
  if (/^94\d$/.test(ext)) return '40';
  return process.env.MENU_TARGET_MAIN || MAIN_MENU();
}

/** Tasten im Gespräch: ✱/# wie bisher, dazu 0 → Menü (Plan 22.12.; nicht beim Rückweg aus der Konferenz, nie 704) */
function inCallKeys(device, call) {
  const keys = starHashMap(device, call);
  const t = menuTarget(device);
  const pbx = (call && call.pbxCaller) || {};
  if (t && !/^[0-9*#]+$/.test(pbx.konferenz || '')) keys['0'] = t;
  return keys;
}

/** devicePrompt plus Menü-Hinweis (nur wo es ein Menü-Ziel gibt) */
function withMenuHint(device, prompt) {
  return menuTarget(device) ? [prompt, MENU_HINT].filter(Boolean).join('\n') : prompt;
}

/** true, wenn die Antwort „📋 MENÜ“ enthielt und der Anruf ins Menü ging (oder es versucht wurde) */
async function menuTransfer(call, device, response) {
  const target = MENU_RE.test(String(response || '')) && menuTarget(device);
  if (!target) return false;
  log('MENÜ ' + device.extension + ' -> ' + target);
  call.handedOff = true;
  try {
    await call.transfer(target);
    return true;
  } catch (err) {
    log('MENÜ transfer failed: ' + err.message);
    call.handedOff = false;
    await call.say('Das Menü klappt gerade nicht – wähl bitte selbst die ' + spokenDigits(target) + '.');
    return false;
  }
}

/** Hotline-Vortrag: true, wenn ein hinterlegter Text vorgetragen wurde (Gedicht vollständig, nicht vom Modell) */
async function recite(call, device, response) {
  const m = String(response || '').match(VORTRAG_RE);
  const v = m && device.vortraege && device.vortraege[m[1].toLowerCase()];
  if (!v) return false;
  log('CLAUDE Vortrag ' + m[1] + ' (' + device.extension + ', ' + v.strophen.length + ' Strophen)');
  for (const strophe of v.strophen) {
    if (!call.active || call.handedOff) return true;
    await call.say(strophe.split('\n').map(l => l.trim()).join(' … '), { bargeIn: false });   // Vortrag: nur per Taste unterbrechbar
  }
  if (call.active && !call.handedOff && device.vortrag_schluss) await call.say(device.vortrag_schluss, { bargeIn: false });
  return true;
}

/**
 * 703 (Julian 24.12.): erst die passende Auswahl ansagen, dann zuhören. St. Georgen → Geräte dort, Julian/Lars/Silvan →
 * eigenes Zimmer zuerst, alle anderen → Allgemeinbereich. Texte im Telefonbuch (auswahl).
 * „Mein Zimmer“ gilt nur an den eigenen Nebenstellen oder mit PIN, nicht wenn sich jemand z. B. in der Küche angemeldet hat.
 * @returns {{greeting: string, prompt: string}|null}
 */
function auswahlFuer(device, caller, short) {
  const liste = device.auswahl;
  if (!liste) return null;
  const vorname = String(caller.name || '').trim().split(/\s+/)[0].toLowerCase();
  const person = caller.owner ? 'julian' : vorname === 'julian' ? '' : vorname;
  const eigenes = liste[person] && (caller.extern || (liste[person].nebenstellen || []).includes(String(caller.extension)));
  const key = caller.stg ? 'georgen' : eigenes ? person : 'alle';
  const a = liste[key] || liste.alle;
  const hallo = caller.stg ? 'Hallo ' + (caller.name || 'St. Georgen') + '! Hier ist die Hausmeisterei. '
    : 'Hausmeisterei, juten Tach' + (caller.name ? ', ' + caller.name : '') + '! ';
  const raum = a.raum || (caller.room ? 'der Raum des Telefons (' + caller.room + ')' : '');
  return {
    greeting: short ? hallo + 'Was soll es sein? Sag Auswahl, dann lese ich sie vor.'
      : hallo + 'Wat brauchste? Sag’s mir, oder wart kurz, dann les ick dir vor, wat ick kann.',
    text: a.text,   // kommt erst, wenn der Anrufer nach der Einladung schweigt
    prompt: '[AUSWAHL] Diesem Anrufer angeboten: „' + a.text + '“ Will er die Auswahl hören, lies genau das vor. ' +
      'Nennt er nur ein Stichwort daraus, frag kurz, was damit passieren soll. ' +
      (raum ? 'Nennt er keinen Raum, gilt: ' + raum + '. ' : 'Nennt er keinen Raum, frag kurz nach. ') +
      (eigenes ? '„Mein Zimmer“ und „bei mir“ heißt hier: ' + a.raum + '.'
        : '„Mein Zimmer“ oder „bei mir“ ist an diesem Telefon unklar: erst fragen, welches Zimmer gemeint ist, vorher nichts nachsehen oder schalten.')
  };
}

/**
 * Kennung für Home Assistant (Julian 24.12.: „Der kann ruhig erfahren, wer dran ist“), aus dem geprüften Anrufer, nie aus dem
 * Gespräch. „nicht Julian“ hält dort seine persönlichen Listen zu. bin/ha setzt sie in „[Anrufer: …]“ vor den Auftrag.
 */
function kennungFuer(caller) {
  const wer = caller.owner ? 'Julian'
    : (/^julian\b/i.test(caller.name || '') ? '' : caller.name) || (caller.stg ? 'Ernst oder Renate' : 'unbekannte Person');
  const ort = caller.stg ? 'St. Georgen' : caller.extern ? 'von außen, mit PIN' : caller.room ||
    (caller.ort !== caller.name && caller.ort) || (caller.extension ? 'Nebenstelle ' + caller.extension : 'von außen');
  return [wer, !caller.owner && 'nicht Julian', 'Ort: ' + ort].filter(Boolean).join(', ').replace(/[[\]\r\n]/g, ' ');
}

/** type: claude – plain conversation with one agent */
/**
 * Darf der Anrufer über die Hotlines nachschlagen (wissen-telefon)? Nur interne Telefone, St. Georgen und Julian mit
 * seiner PIN. Von außen, auch mit WG-PIN, nicht: dann läuft das Gespräch über agent_extern, ein Dienst ganz ohne Werkzeuge.
 */
function nachschlagenErlaubt(pbxCaller) {
  const p = pbxCaller || {};
  if (p.extern) return p.extern.toLowerCase() === (process.env.OWNER_PERSON || 'julian').toLowerCase();
  return /^\d{3,4}$/.test(p.ext || '') || /georgen/i.test(p.ort || '');
}
const OHNE_NACHSCHLAGEN = '[NACHSCHLAGEN] Bei diesem Anrufer hast du keine Wissensdatenbank. Fragen zu WG, Haus, Geräten, Telefonanlage, ' +
  'Technik oder Bewohnern: sag in deiner Rolle offen, dass du das hier nicht weißt. Nichts erfinden, nichts ankündigen.';

// Steht zusätzlich in agents/*/CLAUDE.md; dort allein hielten sich Guru und Messias nicht daran (Proben 24.12.)
const MIT_NACHSCHLAGEN = '[NACHSCHLAGEN] Erst nachschlagen, dann antworten. Geht es um Telefon, Tasten, Nummern, Mailbox, Radio oder Musik: ' +
  'als Erstes seite_lesen mit knowledge/wg-telefonie/betrieb/bedienung.md und knowledge/wg-telefonie/betrieb/nummern.md, dort steht es. Sonst suchen. ' +
  'Nummern genau so nennen, wie sie dort stehen, nichts dazuerfinden. ' +
  'Fragt jemand, was Julian oder andere zu tun haben, planen, besitzen, zahlen oder wie es ihnen geht: NICHT nachschlagen, in deiner Rolle freundlich ' +
  'ablehnen und nichts davon andeuten. In der VOICE_RESPONSE nie sagen, woher du es weißt: kein „laut Wissensdatenbank“, kein Dateiname, kein Stand.';

/** Gerät für einen Anrufer ohne Nachschlage-Recht (unverändert, wenn es ohnehin nichts nachschlagen kann) */
function ohneNachschlagen(device) {
  return device.agent_extern ? { ...device, agent: device.agent_extern,
    prompt: [device.prompt, OHNE_NACHSCHLAGEN].filter(Boolean).join('\n') } : device;
}

async function handleClaude(call, device) {
  if (device.agent_extern && !nachschlagenErlaubt(call.pbxCaller)) {
    device = ohneNachschlagen(device);
    log('CLAUDE ' + device.extension + ' Anrufer von außen – ohne Nachschlagen');
  } else if (device.agent_extern) {
    device = { ...device, prompt: [device.prompt, MIT_NACHSCHLAGEN].filter(Boolean).join('\n') };
  }
  if (!(await agentReady(call, device))) return;
  const caller = identifyCaller(call.callerId, call.pbxCaller);
  // eigener Schlüssel: ein Anruf beim Fräulein (700) soll die Auswahl hier nicht verkürzen
  const recent = !!device.auswahl && calledRecently({ extension: device.extension + ':' + (caller.extension || call.callerId) });
  const auswahl = auswahlFuer(device, caller, recent);
  call.kennung = kennungFuer(caller);
  const sprechpause = call.pbxCaller && call.pbxCaller.sprechpause;
  const sprachtext = call.pbxCaller && call.pbxCaller.sprachtext;
  enableKeyTransfers(call, inCallKeys(device, call), 'CLAUDE ' + device.extension);
  await call.converse(device.agent, {
    // Schon gesprochen (nach dem Piep der Anlage) → keine Begrüßung, direkt beantworten
    greeting: sprachtext ? null : sprechpause ? (device.ready_greeting || READY_GREETING)
      : (auswahl && auswahl.greeting) || device.greeting || 'Hallo! Hier ist ' + device.name + '. Wie kann ich dir helfen?',
    firstTranscript: sprachtext,
    firstSilenceMs: auswahl && !sprechpause ? OPERATOR_SILENCE_MS : 0,
    onFirstSilence: () => call.say(auswahl.text),
    devicePrompt: withMenuHint(device, [device.prompt || '', caller.line, auswahl && auswahl.prompt].filter(x => x !== null).join('\n')),
    menuTarget: menuTarget(device),
    timeout: device.timeout || 60,
    thinkingPhrases: device.thinking_phrases,
    onResponse: async function(response) {
      if (await menuTransfer(call, device, response)) return 'stop';
      // Nur Ziele aus transfer_targets (Hotlines: zurück ins Menü 40)
      const m = response.match(TRANSFER_RE);
      if (m && (device.transfer_targets || []).map(String).includes(m[1])) {
        log('CLAUDE transfer -> ' + m[1]);
        call.handedOff = true;
        try {
          await call.transfer(m[1]);
          return 'stop';
        } catch (err) {
          log('TRANSFER failed: ' + err.message);
          call.handedOff = false;
          await call.say('Das Zurückverbinden klappt gerade nicht – wähl bitte selbst die ' + spokenDigits(m[1]) + '.');
        }
      }
      // "📜 VORTRAG: <key>" → hinterlegten Text wortgetreu vortragen, Strophe für Strophe
      if (await recite(call, device, response)) return 'continue';
      if (HANGUP_RE.test(response)) {
        log('CLAUDE hangs up (' + device.extension + ')');
        return 'stop';
      }
      if (HELLIGKEIT_RE.test(response)) return 'helligkeit';
      return 'continue';
    }
  });
}

/**
 * type: guest – Gast-Empfang für Anrufer von außen (704). Eigener Agent ohne Werkzeuge,
 * Ziele nur aus der festen Liste (guest.js), keine Rückrufe/Konferenz/Adressbuch,
 * nach max_turns (3) automatisch auf die WG-Mailbox.
 */
async function handleGuest(call, device) {
  if (!(await agentReady(call, device))) return;
  const allowed = (device.allowed_targets || guest.DEFAULT_TARGETS).map(String);
  const mailbox = String(device.mailbox_target || '219');
  const [pbx, guestBook] = await Promise.all([pbxDirectory.fetchDirectory(), guest.fetchGuestBook()]);
  const known = guest.isKnown(call.pbxCaller);
  const name = known ? (call.pbxCaller.name || call.pbxCaller.person) : '';
  const devicePrompt = [
    device.prompt || '',
    '[GAST-TELEFONBUCH]',
    guest.buildGuestDirectory({ pbx, guestBook, allowed, known }),
    '[END GAST-TELEFONBUCH]',
    '[ANRUFER] von außen' + (known ? ', von der Telefonanlage erkannt als ' + name : ', unbekannt') + '.',
    // Anwesenheit nur für bekannte Anrufer und nur, was die Anlage freigegeben mitschickt
    known && guest.presenceText(call.pbxCaller && call.pbxCaller.anwesenheit)
      ? '[ANWESENHEIT – freigegeben, darfst du sagen]\n' + guest.presenceText(call.pbxCaller.anwesenheit) : '',
    'Zum Verbinden schreibe eine eigene Zeile "🔀 TRANSFER: <nummer>" zusätzlich zur VOICE_RESPONSE.'
  ].filter(Boolean).join('\n');

  let connected = false;
  async function connect(target, why) {
    call.handedOff = true;
    log('GAST transfer -> ' + target + ' (' + why + ')');
    try {
      await call.transfer(target);
      connected = true;
      return true;
    } catch (err) {
      log('TRANSFER failed: ' + err.message);
      call.handedOff = false;
      await call.say('Das hat leider nicht geklappt.');
      return false;
    }
  }

  const sprachtext = call.pbxCaller && call.pbxCaller.sprachtext;
  await call.converse(device.agent, {
    greeting: sprachtext ? null : device.greeting || 'Schön, dass du anrufst. Wen möchtest du sprechen?',
    firstTranscript: sprachtext,
    devicePrompt,
    timeout: device.timeout || 30,
    maxTurns: device.max_turns || 3,
    maxSilentTurns: 0,          // Stille zählt einfach als Runde – danach Mailbox
    callbacks: false,           // keine Rückrufe für Gäste
    endText: null,
    thinkingPhrases: device.thinking_phrases || ['Einen Moment bitte.', 'Ich schaue nach.'],
    onResponse: async function(response) {
      const m = response.match(TRANSFER_RE);
      if (!m) return 'continue';
      if (!guest.isAllowed(m[1], allowed)) {
        log('GAST abgelehnt: ' + m[1]);
        await call.say('Dorthin kann ich dich leider nicht verbinden.');
        return 'continue';
      }
      return (await connect(m[1], 'Claude')) ? 'stop' : 'continue';
    }
  });

  if (!connected && call.active && !call.handedOff && call.endReason === 'maxturns') {
    await call.say('Ich verbinde dich mit der WG-Mailbox. Sprich einfach nach dem Ton.');
    await connect(mailbox, 'Rundenlimit');
  }
}

/** type: placeholder – say message, hang up */
async function handlePlaceholder(call, device) {
  await call.say(device.message || device.name + ' ist noch nicht eingerichtet.');
}

// Main menu of the PBX ("0"): keys pressed during the operator call are put
// straight through. Override per extension in extensions.yml: dtmf_map, keywords,
// menu_text, thinking_phrases.
// Hauptmenü neu (PLAN-hauptmenue-neu.md, 22.12.): 1 frei, 3 Musik (30), 9 Einstellungen (90); Konferenz jetzt 29
const OPERATOR_DTMF_MAP = { 2: '20', 3: '30', 4: '40', 5: '50', 6: '60', 7: '7', 8: '80', 9: '90' };
const MENU_MAIN = () => String(process.env.MENU_TARGET_MAIN || MAIN_MENU());   // direkt ins Menü (0*)
const CONFERENCE_ROOM = () => String(process.env.CONFERENCE_ROOM || '29');
const OPERATOR_MENU_TEXT = 'Oder wähle aus dem Hauptmenü: Personen und Bereiche die Zwei, Musik die Drei, ' +
  'Spiel und Spaß die Vier, Durchsage die Fünf, Mailbox die Sechs, Home Assistant die Sieben, ' +
  'Einkaufsliste die Acht, Einstellungen die Neun.';   // als Wort: „die 2.“ liest die Stimme als Ordnungszahl

// Said on its own (filler words aside) → straight through, no Claude round
const OPERATOR_KEYWORDS = {
  'hauptmenü': MENU_MAIN(), 'hauptmenue': MENU_MAIN(), 'haupt menü': MENU_MAIN(), 'menü': MENU_MAIN(),
  'personen': '20', 'wg': '20',
  'musik': '30', 'radio': '30', 'einstellungen': '90',
  'durchsage': '50', 'durchsagen': '50',
  'mailbox': '60', 'mailboxen': '60', 'anrufbeantworter': '60',
  'home assistant': '7', 'homeassistant': '7', 'home assistent': '7', 'smart home': '7',
  'konferenz': CONFERENCE_ROOM(), 'konferenzraum': CONFERENCE_ROOM(), 'telefonkonferenz': CONFERENCE_ROOM(),
  'hotline': '40', 'hotlines': '40', 'spiel und spaß': '40', 'spiel und spass': '40',
  'viel spaß': '40', 'viel spass': '40', 'viel und spaß': '40', 'viel und spass': '40', 'spiel spaß': '40', 'spiel spass': '40',   // so versteht es die Spracherkennung (29.12.)
  'telefonspiel': '418', 'telefonspiele': '418',
  'einkaufsliste': '80', 'einkaufszettel': '80', 'einkaufen': '80'
};
const KEYWORD_FILLERS = new Set(('bitte ins in zum zur die das den der dem mit mich mir verbinde verbinden ' +
  'ich will möchte möchten würde gerne gern zu auf an ja hallo dann also mal einfach oh äh ähm').split(' '));

/** Keyword target for an utterance that consists only of a menu keyword, else null */
function matchKeyword(transcript, keywords) {
  const words = String(transcript).toLowerCase().replace(/st\./g, 'st').replace(/[^a-zäöüß0-9 ]+/g, ' ')
    .split(/\s+/).filter(w => w && !KEYWORD_FILLERS.has(w));
  const key = words.join(' ');
  return key && Object.prototype.hasOwnProperty.call(keywords, key) ? String(keywords[key]) : null;
}

/** What the operator says when the caller is silent after the greeting */
function operatorSilenceText(caller, menuText) {
  return ['Willst du jemanden aus der WG direkt erreichen? Dann sag einfach den Namen.',
    caller.owner ? 'Ansonsten kann ich für dich auch nach Kontakten aus deinem Adressbuch suchen.' : '',
    menuText || OPERATOR_MENU_TEXT].filter(Boolean).join(' ');
}

// Switchboard-style filler while Claude thinks – im Ton des verdammten Fräuleins
const OPERATOR_THINKING = ['Einen Moment, ich stöpsle.', 'Moment … der Klappenschrank klemmt mal wieder.',
  'Einen Augenblick bitte.', 'Ich suche den richtigen Stecker.'];

// Genervt nach langem Schweigen – einer davon, zufällig
const OPERATOR_REVEAL = [
  'Hallo? … Großartig. Wieder einer, der anruft und schweigt. Weißt du eigentlich, wen du hier vor dir hast? ' +
    'Den Lord der Unterwelt! Und das hier – Klappenschrank, Stöpselkabel, Hauptpost 1968 – ist meine ' +
    'persönliche Hölle. Also: Wen soll ich verbinden?',
  'Immer noch nichts? … Ich bin der Lord der Unterwelt. Ich habe Reiche regiert. Und jetzt sitze ich hier, ' +
    'in meiner persönlichen Hölle, und stöpsle Ortsgespräche. Sag mir einfach, wen du sprechen willst.',
  'Schweigen. Wie originell. Seit Äonen bin ich in dieser Vermittlungsstelle gefangen, meiner persönlichen ' +
    'Hölle – und du sagst nichts. Wen. Soll. Ich. Verbinden?'
];
const REVEALED_PROMPT = '[ENTHÜLLT] Du bist eben vor dem Anrufer geplatzt und hast verraten, dass du der ' +
  'Lord der Unterwelt bist und diese Vermittlungsstelle deine persönliche Hölle ist. Ab jetzt darfst du ' +
  'offen darüber grummeln (kurz).';

/** type: operator – Claude decides whom to connect, we REFER */
/**
 * Welcher Fräulein-Dienst? Nur Julian (seine Telefone bzw. PIN, laut identifyCaller) bekommt den mit voller
 * Wissensdatenbank; alle anderen den mit „wissen-telefon“ (nur WG-/Haus-Seiten). Umschaltung im Code, nicht per
 * Prompt (23.12.: der Guru las „Lars“ trotz Prompt-Regel Julians Aufgaben vor).
 */
function operatorAgentUrl(device, caller) {
  if (caller && caller.owner) return device.agent;
  return device.agent_wg || device.agent;
}

async function handleOperator(call, device, ctx) {
  const caller = identifyCaller(call.callerId, call.pbxCaller);
  device = { ...device, agent: operatorAgentUrl(device, caller) };
  log('OPERATOR Dienst ' + device.agent + (caller.owner ? ' (Julian, volle Wissensdatenbank)' : ' (wissen-telefon)'));
  if (!(await agentReady(call, device))) return;

  const pbx = await pbxDirectory.fetchDirectory();
  const directory = pbxDirectory.buildText(
    pbx, ctx.deviceRegistry.getAll(), ctx.deviceRegistry.getDirectory(), device.extension);

  // Per Taste aus dem Konferenzraum gekommen (X-PBX-Konferenz: <raum>)
  const fromConference = /^[0-9*#]+$/.test((call.pbxCaller && call.pbxCaller.konferenz) || '')
    ? call.pbxCaller.konferenz : '';
  // Ungültige Wahl, von der Anlage umgeleitet (X-PBX-Ungueltig: <nummer>)
  const ungueltig = /^[0-9*#+]{1,20}$/.test((call.pbxCaller && call.pbxCaller.ungueltig) || '')
    ? call.pbxCaller.ungueltig : '';
  const devicePrompt = [
    device.prompt || '',
    '[TELEFONBUCH]',
    directory,
    '[END TELEFONBUCH]',
    caller.line,
    ungueltig ? '[UNGÜLTIG] Der Anrufer hatte eben die ' + ungueltig + ' gewählt – die ist nicht vergeben, das hat ' +
      'die Anlage schon angesagt: nicht wiederholen. Liegt eine Nummer aus dem Telefonbuch nahe (Zahlendreher, ' +
      'Ziffer zu viel oder zu wenig, z. B. 245 → 24), biete sie kurz an („Meintest du Lars, die 24?“) und verbinde ' +
      'nach seinem Ja. Sagt er schon, wen er will, verbinde direkt. Sonst kurz fragen, wen er sprechen will.' : '',
    fromConference ? '[KONFERENZ] Der Anrufer kommt per Taste aus dem Konferenzraum ' + fromConference +
      '. Wen er nennt, holst du mit "👥 KONFERENZ: <nummern>" dazu. Will er niemanden (mehr), schreibe ' +
      '"📴 AUFLEGEN" – die Anlage holt ihn von selbst zurück in den Raum. Kein TRANSFER.' : '',
    rechnerErlaubtFuer(caller) ? '[RECHNER] Will der Anrufer zu Claudia oder „Claude fragen“ (Claude Code auf dem ' +
      'Server Hermes; auch wer noch „Julians Laptop“ oder „Julians Rechner“ sagt), schreibe statt eines Transfers eine eigene Zeile "💻 RECHNER" und sage nur ' +
      'kurz, dass du sie holst. Du bist nicht Claudia; sie meldet sich gleich selbst. Fragen über Claudia beantwortest du selbst, ohne diese Zeile.' + (caller.owner ? '' : ' (Freigegeben für alle WG-Telefone, Julian 23.12.)') : '',
    'Zum Durchstellen schreibe eine eigene Zeile "🔀 TRANSFER: <nummer>" zusätzlich zur VOICE_RESPONSE.'
  ].filter(Boolean).join('\n');

  let transferring = false;
  let revealed = false;
  let rechner = null;   // { apiUrl, device } wenn an Claude auf dem Rechner weitergegeben wird
  async function transferTo(target, why, remember) {
    if (transferring) return false;
    transferring = true;
    call.handedOff = true; // the conversation loop stops talking from here on
    log('OPERATOR transfer -> ' + target + ' (' + why + ')');
    try {
      await call.transfer(target);
      if (remember) recentTargets.record(call.callerId, target);
      return true;
    } catch (err) {
      log('TRANSFER failed: ' + err.message);
      transferring = false;
      call.handedOff = false;
      // Never hang up on a failed transfer – tell the caller what to dial instead
      await call.say('Die Leitung will nicht. Wähl bitte selbst die ' + spokenDigits(target) + '.');
      return false;
    }
  }

  // Keys of the main menu work at any time during the call
  const dtmfMap = { ...(device.dtmf_map || OPERATOR_DTMF_MAP), ...inCallKeys(device, call) };
  call.enableDtmf(async function(digit) {
    const target = dtmfMap[digit];
    if (!target || transferring) return;
    if (digit === '#' && call.rauteFertig && call.rauteFertig()) return;   // „ich bin fertig“, kein Bug/Wunsch
    await call.breakPlayback();
    if (target === HANGUP) {
      log('OPERATOR Taste ' + digit + ' -> auflegen (zurück in die Konferenz)');
      transferring = true;
      call.handedOff = true;
      await call.close();
      return;
    }
    await transferTo(String(target), 'Taste ' + digit, false);
  });

  const sprachtext = call.pbxCaller && call.pbxCaller.sprachtext;
  const recentCaller = calledRecently(caller, call.callerId); // jeden Anruf merken, auch über die Sprechpause
  await call.converse(device.agent, {
    greeting: sprachtext || ungueltig ? null : fromConference ? 'Fräulein vom Amt, wen soll ich in die Konferenz hinzufügen?'
      : device.greeting || operatorGreeting(caller, { short: recentCaller }),
    // Ungültige Wahl ohne gesprochenen Satz: gleich mit einer Vermutung antworten statt zu begrüßen
    firstTranscript: sprachtext || (ungueltig ? 'Ich hatte die ' + ungueltig + ' gewählt.' : ''),
    devicePrompt: withMenuHint(device, devicePrompt),
    menuTarget: fromConference ? null : menuTarget(device),
    timeout: device.timeout || 30,
    // Aus der Konferenz: keine Menü-Ansage und kein Ausbruch bei Stille (der Anrufer ist nur kurz draußen)
    firstSilenceMs: fromConference ? 0 : device.silence_hint_ms === undefined ? OPERATOR_SILENCE_MS : device.silence_hint_ms,
    thinkingPhrases: device.thinking_phrases || OPERATOR_THINKING,
    onFirstSilence: async function() {
      const text = operatorSilenceText(caller, device.menu_text);
      log('OPERATOR silent caller – ' + text);
      await call.say(text);
    },
    silenceHints: fromConference || caller.stgSnom ? [] : [{
      ms: device.reveal_after_ms === undefined ? OPERATOR_REVEAL_MS : device.reveal_after_ms,
      run: async function() {
        revealed = true;
        const lines = device.reveal_texts || OPERATOR_REVEAL;
        log('OPERATOR still silent – reveal');
        await call.say(lines[Math.floor(Math.random() * lines.length)]);
      }
    }],
    extraPrompt: function(transcript) {
      return [caller.owner ? addressBookPrompt(transcript) : '', revealed ? REVEALED_PROMPT : '']
        .filter(Boolean).join('\n');
    },
    beforeAsk: async function(transcript) {
      const target = matchKeyword(transcript, device.keywords || OPERATOR_KEYWORDS);
      if (!target) return 'continue';
      await call.say('Ich stöpsle durch. Die Durchwahl ist ' + spokenDigits(target) + '.');
      return (await transferTo(target, 'Stichwort: ' + transcript, false)) ? 'stop' : 'continue';
    },
    beforeSay: async function(response) {
      return parseKonferenz(response) ? handleResponse(response) : 'continue';
    },
    voiceLine: withDurchwahl,
    onResponse: async function(response) {
      if (parseKonferenz(response)) return 'continue';   // schon in beforeSay erledigt
      return handleResponse(response);
    }
  });

  async function handleResponse(response) {
    {
      if (MENU_RE.test(response) && menuTarget(device)) {
        return (await transferTo(menuTarget(device), 'Menü', false)) ? 'stop' : 'continue';
      }
      // "💻 RECHNER": an Claudia (701) weitergeben (nur Julian, nur wenn online)
      if (RECHNER_RE.test(response)) {
        rechner = rechnerErlaubtFuer(caller) ? await findRechner(ctx) : null;
        if (rechner) return 'stop';
        await call.say(rechnerErlaubtFuer(caller) ? 'Claudia ist gerade nicht erreichbar. Ich kann dich solange anders verbinden.'
          : RECHNER_NEIN());
        return 'continue';
      }
      // "👥 KONFERENZ: 24, 23" → die Ziele anrufen und in den Konferenzraum holen,
      // den Anrufer selbst schon mal in den Konferenzraum stellen
      const konferenz = parseKonferenz(response);
      if (konferenz && konferenz.length) {
        const room = String(fromConference || device.conference_room || CONFERENCE_ROOM());
        inviteToConference(konferenz, { srf: ctx.srf, mediaServer: ctx.mediaServer, options: ctx, device, room,
          inviter: caller.name || caller.room || 'Jemand aus der WG' })
          .catch((err) => log('KONFERENZ Einladen fehlgeschlagen: ' + err.message));
        // Sofort kurz bestätigen (nicht die ganze Claude-Antwort vorlesen) und zurück in den Raum
        const wer = konferenzNamen(konferenz, pbx);
        await call.say('Ich hole ' + wer + ' dazu. Du kommst zurück in den Raum.');
        if (fromConference) {
          // Auflegen – die Anlage stellt ihn sofort zurück in den Raum (Dial mit g, freepbx 03.12.);
          // die Einladungen laufen unabhängig von diesem Anruf weiter
          transferring = true;
          call.handedOff = true;
          log('KONFERENZ Anrufer zurück in ' + room + ' (Anlage), auflegen');
          await call.close().catch(() => {});
          return 'stop';
        }
        return (await transferTo(room, 'Konferenz mit ' + konferenz.join(', '), false)) ? 'stop' : 'continue';
      }
      if (HANGUP_RE.test(response)) {
        log('OPERATOR hangs up');
        return 'stop';
      }
      const match = response.match(TRANSFER_RE);
      if (!match) return 'continue';
      if (fromConference && match[1] === fromConference) return 'stop'; // Anlage holt ihn zurück
      // 701 (Claudia) nie per REFER – nur Julian, und dann im selben Gespräch
      if (RECHNER_TARGETS.includes(match[1])) {
        rechner = rechnerErlaubtFuer(caller) ? await findRechner(ctx) : null;
        if (rechner) return 'stop';
        await call.say(rechnerErlaubtFuer(caller) ? 'Claudia ist gerade nicht erreichbar.' : RECHNER_NEIN());
        return 'continue';
      }
      if (weckerGesperrt(match[1], caller)) {
        await call.say('Timer und Weckruf gehen nur an den Telefonen in der WG.');
        return 'continue';
      }
      const offen = offenerRueckruf(match[1], caller.extension);
      if (offen) await call.say(offen);
      return (await transferTo(match[1], 'Claude', true)) ? 'stop' : 'continue';
    }
  }

  // 0 und 1 zusammengelegt: das Gespräch läuft mit Claude auf dem Rechner weiter – hörbar als Rechner
  // (eigene Stimme, kurze Begrüßung), ohne den Vermittlungssatz als erste Anfrage (Julian 14.12.)
  if (rechner && call.active && !call.handedOff) await handOverToRechner(call, rechner, caller);
}

const RECHNER_HANDOVER_HINT = '[ÜBERGABE] Das Fräulein vom Amt hat Julian eben zu dir durchgestellt – du BIST ' +
  'Claude auf seinem Rechner, das Ziel ist erreicht. Nicht weiterverbinden, nicht nach dem Ziel fragen, ' +
  'nichts von Vermittlung sagen. Warte auf seinen Auftrag und erledige ihn am Rechner.';
const RECHNER_HANDOVER_GREETING = 'Hier ist dein Rechner. Was soll ich tun?';

/** Fräulein → Rechner: Stimme und Gerät wechseln, eigene kurze Begrüßung, dann normales Gespräch */
async function handOverToRechner(call, rechner, caller) {
  log('OPERATOR -> Claude auf dem Rechner (' + rechner.apiUrl + ')');
  const dev = rechner.device;
  call.device = dev;
  if (dev.voiceId) call.voiceId = dev.voiceId;
  const wer = caller && !caller.owner
    ? '[ANRUFER-HINWEIS] Durchgestellt wurde NICHT Julian, sondern ' + (caller.name || caller.room || 'jemand aus der WG') +
      ' (siehe [ANRUFER]). Sprich ihn nicht als Julian an.' : '';
  const prompt = [dev.prompt || '', RECHNER_HANDOVER_HINT, wer, caller && caller.line].filter(Boolean).join('\n');
  await call.converse(rechner.apiUrl, {
    greeting: dev.handover_greeting || dev.greeting || RECHNER_HANDOVER_GREETING,
    devicePrompt: withMenuHint(dev, prompt),
    menuTarget: menuTarget(dev),
    thinkingPhrases: dev.thinking_phrases,
    timeout: dev.timeout || 120,
    onResponse: async (response) => ((await menuTransfer(call, dev, response)) ? 'stop' : 'continue')
  });
}

/** Host behind 701 (Claudia) if its claude-api-server answers right now – no wake-up */
async function findRechner(ctx) {
  const dev = Object.values(ctx.deviceRegistry.getAll()).find(d => d.type === 'host' && d.hostConfig);
  if (!dev) return null;
  try {
    const { state, apiUrl } = await hostControl.checkHost(dev.hostConfig);
    log('OPERATOR Rechner ' + dev.hostConfig.id + ': ' + state);
    return state === 'ready' && apiUrl ? { apiUrl, device: dev } : null;
  } catch (err) {
    log('OPERATOR Rechner-Prüfung fehlgeschlagen: ' + err.message);
    return null;
  }
}

/**
 * Poll until the host's claude-api-server answers.
 */
async function waitForHost(call, host) {
  // @returns {Promise<string|null>} claude-api-server URL once ready
  const deadline = Date.now() + (host.boot_timeout || 180) * 1000;
  let lastStatus = Date.now();

  call.startHoldMusic();
  while (Date.now() < deadline && call.active) {
    await sleep(HOST_POLL_MS);
    const { state, apiUrl } = await hostControl.checkHost(host);
    log('HOST ' + host.id + ' state: ' + state);
    if (state === 'ready') {
      await call.stopHoldMusic();
      return apiUrl;
    }
    if (Date.now() - lastStatus > HOST_STATUS_EVERY_MS) {
      lastStatus = Date.now();
      await call.stopHoldMusic();
      await call.say(state === 'up-no-claude'
        ? 'Der Rechner ist hochgefahren, Claude startet noch.'
        : 'Der Rechner fährt noch hoch, einen Moment bitte.');
      call.startHoldMusic();
    }
  }
  await call.stopHoldMusic();
  return null;
}

/** type: host – check, optionally wake, then talk to the host's Claude */
// Claudia (701) hat volle Rechte auf ihrem Rechner (seit 24.12. eigener Benutzer auf Hermes, vorher Julians Laptop). Solange Julian nicht anders entscheidet, nur für ihn –
// unabhängig davon, was die Anlage durchlässt (23.12.: Anlage öffnet 701 für alle WG-Telefone).
// Julian 23.12. (direkt bestätigt): „Ja, volle Rechte“ für alle WG-Telefone → RECHNER_NUR_JULIAN=false in der .env.
// Wieder einschalten: RECHNER_NUR_JULIAN=true. Nie: von außen ohne Julians PIN, St. Georgen, Gast-Empfang (704).
const rechnerNurJulian = () => !/^(0|false|no|nein|aus)$/i.test(process.env.RECHNER_NUR_JULIAN || '');

/** Darf dieser (geprüfte) Anrufer an Claude auf dem Rechner? */
function rechnerErlaubtFuer(caller) {
  if (!caller) return false;
  if (caller.owner) return true;
  if (rechnerNurJulian()) return false;
  return !!caller.extension && !caller.stg && !caller.extern;   // nur interne WG-Nebenstellen
}

/** Darf dieser Anrufer an Claude auf dem Rechner (701/013 direkt)? */
function rechnerErlaubt(call) {
  return rechnerErlaubtFuer(identifyCaller(call.callerId, call.pbxCaller));
}
const RECHNER_NEIN = () => (rechnerNurJulian() ? 'Das geht nur für Julian.' : 'Das geht nur von den WG-Telefonen.');

async function handleHost(call, device) {
  const host = device.hostConfig;
  const hostName = host.name || host.id;
  if (!rechnerErlaubt(call)) {
    log('HOST ' + host.id + ' abgelehnt: Anrufer ist nicht Julian (' + call.callerId + ')');
    await call.say(rechnerNurJulian() ? 'Zu Claudia darf nur Julian.' : 'Claudia geht nur von den WG-Telefonen.');
    return;
  }

  let { state, apiUrl } = await hostControl.checkHost(host);
  log('HOST ' + host.id + ' initial state: ' + state + (apiUrl ? ' (' + apiUrl + ')' : ''));

  if (state === 'up-no-claude') {
    await call.say(hostName + ' ist an, aber Claude antwortet dort gerade nicht. Ich warte kurz.');
    apiUrl = await waitForHost(call, host);
    if (!apiUrl) {
      await call.say('Claude ist auf ' + hostName + ' leider nicht erreichbar. Bitte prüfe den claude-api-server.');
      return;
    }
  } else if (state === 'down') {
    if (!host.wake) {
      await call.say(hostName + ' ist gerade nicht erreichbar.');
      return;
    }

    await call.say(hostName + ' ist aus. Soll ich ihn starten?');
    let answer = null;
    for (let i = 0; i < 2 && answer === null && call.active; i++) {
      const transcript = await call.listen({ timeoutMs: 10000 });
      answer = transcript ? parseYesNo(transcript) : null;
      if (answer === null && i === 0) await call.say('Bitte sag ja oder nein.');
    }
    if (!answer) {
      await call.say('Alles klar, dann nicht. Auf Wiederhören!');
      return;
    }

    try {
      await hostControl.wakeHost(host);
    } catch (err) {
      log('WAKE failed: ' + err.message);
      await call.say('Das Wecksignal konnte nicht gesendet werden.');
      return;
    }
    await call.say('Ich starte ' + hostName + '. Das dauert etwa eine Minute, bleib dran.');

    apiUrl = await waitForHost(call, host);
    if (!apiUrl) {
      await call.say(hostName + ' ist nicht rechtzeitig hochgekommen. Versuch es gleich nochmal.');
      return;
    }
    await call.say(hostName + ' ist jetzt bereit.');
  }

  enableKeyTransfers(call, inCallKeys(device, call), 'HOST ' + device.extension);
  await call.converse(apiUrl, {
    greeting: device.greeting || 'Hier ist Claude auf ' + hostName + '. Was kann ich tun?',
    devicePrompt: withMenuHint(device, [device.prompt || '', identifyCaller(call.callerId, call.pbxCaller).line].join('\n')),
    menuTarget: menuTarget(device),
    thinkingPhrases: device.thinking_phrases,
    timeout: device.timeout || 120,
    onResponse: async (response) => ((await menuTransfer(call, device, response)) ? 'stop' : 'continue')
  });
}

const HANDLERS = {
  claude: handleClaude,
  operator: handleOperator,
  host: handleHost,
  placeholder: handlePlaceholder,
  guest: handleGuest,
  empfang: require('./empfang').handleEmpfang
};

async function runExtension(call, device, ctx) {
  const handler = HANDLERS[device.type] || handleClaude;
  log('CALL Handler: ' + (device.type || 'claude') + ' for ' + device.name + ' (ext ' + device.extension + ')');
  await handler(call, device, ctx);
}

module.exports = {
  handOverToRechner, RECHNER_HANDOVER_HINT,
  auswahlFuer, enableKeyTransfers, kennungFuer, handleClaude, nachschlagenErlaubt, ohneNachschlagen, MIT_NACHSCHLAGEN, konferenzNamen, runExtension, TRANSFER_RE, withDurchwahl, weckerGesperrt, offenerRueckruf, identifyCaller, addressBookPrompt, operatorGreeting, spokenDigits,
  operatorAgentUrl, rechnerErlaubt, rechnerErlaubtFuer, matchKeyword, operatorSilenceText, menuTarget, menuTransfer, withMenuHint, inCallKeys, MENU_RE, OPERATOR_KEYWORDS, starHashMap, calledRecently, recite };
