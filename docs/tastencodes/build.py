#!/usr/bin/env python3
"""Baut fritzbox.html und freepbx.html aus template.html + *-data.json."""
import json, re, pathlib
here = pathlib.Path(__file__).parent
tpl = (here / "template.html").read_text()

PAGES = {
 "fritzbox.html": dict(
  data="fritzbox-data.json",
  title="Stern-Raute-Codes",
  h1='Stern-<em>✱</em>-Raute-<em>#</em>-Codes',
  sub="Tastencodes für die FRITZ!Box und klassische ISDN- und T-Net-Leistungsmerkmale: Leitung wählen, intern anrufen, umleiten, unterdrücken und die Service-Codes, die nicht im Handbuch stehen.",
  warn='<b>Vorsicht:</b> <span class="mono">#991*15901590*</span> setzt die FRITZ!Box auf Werkseinstellungen zurück, alle Rufnummern und Zugangsdaten sind danach weg. Codes mit dem Badge „Forum / Ratgeber“ oder „alte Firmware“ vorher an einem unkritischen Telefon testen.',
  placeholder="Suchen: umleiten, ISDN, anonym, **9 …",
  badges=[{"re":"veraltet|alte","cls":"b-old","label":"alte Firmware"},{"re":"avm|offiziell","cls":"b-avm","label":"AVM offiziell"},{"re":"mehrere","cls":"b-multi","label":"mehrere Quellen"},{"re":"","cls":"b-forum","label":"Forum / Ratgeber"}],
  foot="Stand der Recherche: Dezember 2026. Codes können je nach FRITZ!OS-Version, Modell und Anbieter abweichen. Viele ISDN-Leistungsmerkmale gibt es seit der Umstellung auf IP-Anschlüsse nur noch, wenn der Anbieter sie per Keypad weiterreicht."),
 "freepbx.html": dict(
  data="freepbx-data.json",
  title="FreePBX-Sterncodes pbx2026",
  h1='FreePBX-<em>✱</em>Codes',
  sub="Alle Feature Codes der WG-Anlage pbx2026: die Standard-Codes der installierten FreePBX-Module, die Codes im Gespräch und die eigenen Wählnummern aus dem Nummernplan. Jeweils mit Vermerk, ob der Code auf der Anlage gerade aktiv ist.",
  warn='<b>Hinweis:</b> Codes im Kapitel „Im Gespräch“ wirken nur während eines Gesprächs, und nur wenn das Telefon Töne (DTMF) sendet – Wählscheiben können das nicht. <span class="mono">**</span> ist vor dem Wählen Pickup, im Gespräch Auflegen.',
  placeholder="Suchen: Umleitung, Mailbox, parken, *72 …",
  badges=[{"re":"^aus","cls":"b-old","label":"Standard, hier aus"},{"re":"aktiv","cls":"b-avm","label":"auf pbx2026 aktiv"},{"re":"","cls":"b-multi","label":"eigener Code (Nummernplan)"}],
  foot="Ausgelesen am 05.12.2026 aus /etc/asterisk und den FreePBX-Modulen auf pbx2026. Feature Codes lassen sich unter Admin → Feature Codes ändern; dann gilt diese Liste nicht mehr."),
}

for out, c in PAGES.items():
    data = json.loads((here / c["data"]).read_text())
    s = tpl
    s = re.sub(r"<title>.*?</title>", f"<title>{c['title']}</title>", s, count=1)
    s = re.sub(r"<h1>.*?</h1>", f"<h1>{c['h1']}</h1>", s, count=1, flags=re.S)
    s = re.sub(r'(<p class="sub">).*?(</p>)', lambda m: m[1]+c["sub"]+m[2], s, count=1, flags=re.S)
    s = re.sub(r'(<div class="warnbox">).*?(</div>)', lambda m: m[1]+c["warn"]+m[2], s, count=1, flags=re.S)
    s = re.sub(r'placeholder="[^"]*"', f'placeholder="{c["placeholder"]}"', s, count=1)
    s = re.sub(r"/\*DATA\*/.*?/\*/DATA\*/", lambda m: "/*DATA*/"+json.dumps(data, ensure_ascii=False).replace("</","<\\/")+"/*/DATA*/", s, count=1, flags=re.S)
    s = re.sub(r"/\*BADGES\*/.*?/\*/BADGES\*/", lambda m: "/*BADGES*/"+json.dumps(c["badges"], ensure_ascii=False)+"/*/BADGES*/", s, count=1, flags=re.S)
    s = re.sub(r'(<p id="footnote">).*?(</p>)', lambda m: m[1]+c["foot"]+m[2], s, count=1, flags=re.S)
    (here / out).write_text(s)
    # Variante für Home Assistant (/local/docs/): mit Rücklink zur Übersicht
    www = here / "www"; www.mkdir(exist_ok=True)
    back = '<a class="back" href="index.html">← Alle Docs</a>'
    head = '<!doctype html>\n<html lang="de">\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">\n'
    (www / out).write_text(head + s.replace('<header class="top">', back + '\n  <header class="top">', 1))
    print(out, sum(len(k["codes"]) for k in data["kategorien"]), "Codes")

# Übersicht docs/index.html
import shutil
shutil.copy(here / "docs-index.html", here / "www" / "index.html")
print("www/index.html")
