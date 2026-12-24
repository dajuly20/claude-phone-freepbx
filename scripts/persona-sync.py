#!/usr/bin/env python3
"""Persönlichkeit & Kontext aus der Mappe in die Agenten-Prompts übernehmen.

Quelle: ~/shared-wg-telefonie/claudeProjects/shared-wg-telefonie/stimmen/persona/<id>.md (eine Quelle je Persona).
Ziel:   agents/<agent>/CLAUDE.md zwischen <!-- PERSONA BEGIN <id> --> und <!-- PERSONA END -->
        (fehlt der Block, wird er nach der ersten Absatzgruppe unter dem Titel eingefügt).
Aufruf: scripts/persona-sync.py [--check]   (--check: nur melden, ob etwas veraltet ist, Exit 1)
"""
import os, re, sys

REPO = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
QUELLE = os.environ.get('PERSONA_DIR', os.path.expanduser(
    '~/shared-wg-telefonie/claudeProjects/shared-wg-telefonie/stimmen/persona'))
ZIELE = {  # agent → persona
    'vermittlung': 'fraeulein',
    'gast': 'fraeulein',
    'homeassistant': 'hausmeisterin',
}

def block(pid, text):
    return (f'<!-- PERSONA BEGIN {pid} (aus shared-wg-telefonie/stimmen/persona/{pid}.md, '
            f'nicht hier ändern – scripts/persona-sync.py) -->\n'
            f'## Persönlichkeit & Kontext\n\nDas bist du, in deinen eigenen Worten (gilt vor allem anderen in dieser Datei):\n\n{text.strip()}\n<!-- PERSONA END -->')

def neu(inhalt, pid, text):
    b = block(pid, text)
    m = re.search(r'<!-- PERSONA BEGIN .*?<!-- PERSONA END -->', inhalt, re.S)
    if m:
        return inhalt[:m.start()] + b + inhalt[m.end():]
    # nach Titel + erstem Absatz einfügen
    teile = inhalt.split('\n\n', 2)
    if len(teile) < 3:
        return inhalt.rstrip() + '\n\n' + b + '\n'
    return teile[0] + '\n\n' + teile[1] + '\n\n' + b + '\n\n' + teile[2]

def main():
    check = '--check' in sys.argv
    veraltet = []
    for agent, pid in ZIELE.items():
        ziel = os.path.join(REPO, 'agents', agent, 'CLAUDE.md')
        text = open(os.path.join(QUELLE, pid + '.md'), encoding='utf-8').read()
        alt = open(ziel, encoding='utf-8').read()
        n = neu(alt, pid, text)
        if n != alt:
            veraltet.append(f'agents/{agent}/CLAUDE.md ← {pid}')
            if not check:
                open(ziel, 'w', encoding='utf-8').write(n)
    for v in veraltet:
        print(('VERALTET ' if check else 'aktualisiert ') + v)
    if not veraltet:
        print('alle Agenten-Prompts aktuell')
    sys.exit(1 if check and veraltet else 0)

if __name__ == '__main__':
    main()
