/**
 * 28.12.: „Weck mich um halb acht“ landete im eingebauten CronCreate von Claude Code (endet mit der Sitzung, klingelt nie).
 * Run with: node --test test/agent-werkzeuge.test.js
 */
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');

test('Kein Telefon-Agent darf eigene Zeitpläne, Nachrichten oder Workflows von Claude Code nutzen', () => {
  const agents = path.join(__dirname, '../../agents');
  const dateien = fs.readdirSync(agents).map(a => path.join(agents, a, '.claude/settings.json')).filter(f => fs.existsSync(f));
  assert.ok(dateien.length >= 7);
  for (const f of dateien) {
    const deny = JSON.parse(fs.readFileSync(f, 'utf8')).permissions.deny;
    for (const t of ['CronCreate', 'ScheduleWakeup', 'RemoteTrigger', 'PushNotification', 'SendMessage', 'Workflow']) {
      assert.ok(deny.includes(t), f + ' sperrt ' + t + ' nicht');
    }
  }
});

test('Gesperrtes Read: der Agenten-Server gibt die CLAUDE.md selbst mit', () => {
  const server = fs.readFileSync(path.join(__dirname, '../../claude-api-server/server.js'), 'utf8');
  assert.match(server, /READ_GESPERRT && fs\.existsSync\(AGENT_MD\) \? \['--append-system-prompt-file', AGENT_MD\]/);
  assert.match(server, /\.\.\.AGENT_MD_ARGS,/);
});
