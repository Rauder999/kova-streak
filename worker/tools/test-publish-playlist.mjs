// What PUT /api/playlist accepts, against a LOCAL copy of the worker with a
// LOCAL KV store. Nothing here touches production.
//
//   node tools/test-publish-playlist.mjs
//
// One at a time: `wrangler dev --local` holds the local KV sqlite file, so a
// second test started straight after this one cannot seed and dies silently.
//
// The rule it pins down (fixed 2026-12-31): the game's own playlist file is a
// complete publish on its own. The gate used to demand a `scenarios` array
// first and then ignore it whenever a gameFile was present, so publishing
// straight from the game came back as 400.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8794;
const ADMIN = '614861553790877709';

const gameFile = {
  playlistName: 'Test week',
  playlistId: 1,
  shareCode: 'KovaaKsTestShareCode',
  scenarioList: [
    { scenario_name: 'Scenario One', play_Count: 1 },
    { scenario_name: 'Scenario Two', play_Count: 3 },
  ],
};

const vars = Object.fromEntries((await fsp.readFile(path.join(CWD, '.dev.vars'), 'utf8'))
  .split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const payload = b64url(Buffer.from(JSON.stringify({ uid: ADMIN, name: 'Rauder', admin: true, exp: Math.floor(Date.now() / 1000) + 3600 })));
const token = `${payload}.${b64url(crypto.createHmac('sha256', vars.SESSION_SECRET).update(payload).digest())}`;

const dev = spawn('cmd.exe', ['/c', 'npx', 'wrangler', 'dev', '--local', '--port', String(PORT)], { cwd: CWD, windowsHide: true });
let log = ''; dev.stdout.on('data', (b) => { log += b; }); dev.stderr.on('data', (b) => { log += b; });
let up = false;
for (let i = 0; i < 60; i++) {
  try { await fetch(`http://127.0.0.1:${PORT}/api/playlist`); up = true; break; } catch { await new Promise((r) => setTimeout(r, 1000)); }
}
if (!up) { console.log('dev server never came up:\n' + log.slice(-1500)); dev.kill(); process.exit(1); }

const H = { Authorization: `Bearer ${token}`, Origin: 'http://localhost:8080', 'Content-Type': 'application/json' };
const put = async (body) => {
  const r = await fetch(`http://127.0.0.1:${PORT}/api/playlist`, { method: 'PUT', headers: H, body: JSON.stringify(body) });
  let b = null; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
};

const checks = [];
const check = (name, ok, detail) => { checks.push(ok); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

const onlyFile = await put({ weekLabel: 'Week X', gameFile });
check('the game file alone is a complete publish', onlyFile.status === 200, `status ${onlyFile.status} ${JSON.stringify(onlyFile.body).slice(0, 90)}`);
check('its runs come from play_Count', onlyFile.status === 200 && onlyFile.body.scenarios.map((s) => s.requiredRuns).join(',') === '1,3');
check('its share code comes from the file', onlyFile.status === 200 && onlyFile.body.shareCode === 'KovaaKsTestShareCode');

const onlyList = await put({ weekLabel: 'Week Y', shareCode: 'abc', scenarios: [{ name: 'Scenario One', requiredRuns: 2 }] });
check('a plain scenario list still publishes', onlyList.status === 200, `status ${onlyList.status}`);
check('it carries no game file', onlyList.status === 200 && !onlyList.body.gameFile);

const both = await put({ weekLabel: 'Week Z', scenarios: [{ name: 'Ignored', requiredRuns: 9 }], gameFile });
check('with both, the game file wins', both.status === 200 && both.body.scenarios.length === 2 && !both.body.scenarios.some((s) => s.name === 'Ignored'));

const neither = await put({ weekLabel: 'Week Nothing' });
check('neither one is refused', neither.status === 400, `status ${neither.status} ${JSON.stringify(neither.body)}`);
const badFile = await put({ weekLabel: 'Week Bad', gameFile: { playlistName: 'x', scenarioList: [] } });
check('a game file with an empty list is refused', badFile.status === 400, `status ${badFile.status}`);

dev.kill();
const pass = checks.every(Boolean);
console.log(`\n${pass ? 'ALL PASS' : 'SOMETHING FAILED'}`);
process.exit(pass ? 0 : 1); // killing the cmd wrapper leaves the wrangler child holding the loop open
