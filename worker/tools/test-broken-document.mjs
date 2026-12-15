// Regression test for 2026-12-13: one player's unparsable document must not
// take the leaderboard, the chain or the morning sweep down for everyone, and
// must never be overwritten with a default.
//
// Runs the real worker on a LOCAL KV store. Nothing here touches production.
//
//   node tools/test-broken-document.mjs
//
// One at a time: `wrangler dev --local` holds the local KV sqlite file, so a
// second test started straight after this one cannot seed and dies silently.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NS = '5e52796995924648888ab8412642c103';
const PORT = 8792;
const ADMIN = '614861553790877709';

const wrangler = (args) => run('cmd.exe', ['/c', 'npx', 'wrangler', ...args], { cwd: CWD, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
const tmp = (name) => path.join(process.env.TEMP, `corrupt-${process.pid}-${name}`);

async function putRaw(key, buffer, metadata) {
  const f = tmp(key.replace(/[^a-z0-9]/gi, '_') + '.json');
  await fsp.writeFile(f, buffer);
  const args = ['kv', 'key', 'put', key, '--path', f, '--namespace-id', NS, '--local'];
  if (metadata) args.push('--metadata', JSON.stringify(metadata));
  try { await wrangler(args); } finally { await fsp.rm(f, { force: true }); }
}
const put = (key, value, metadata) => putRaw(key, Buffer.from(JSON.stringify(value), 'utf8'), metadata);
// exactly how the key got broken: UTF-8 bytes with a BOM in front
const putWithBom = (key, value) => putRaw(key, Buffer.concat([Buffer.from([0xEF, 0xBB, 0xBF]), Buffer.from(JSON.stringify(value), 'utf8')]));
async function getRaw(key) {
  try { const { stdout } = await wrangler(['kv', 'key', 'get', key, '--namespace-id', NS, '--local']); return stdout; }
  catch { return null; }
}

const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
const target = d.toISOString().slice(0, 10);
const month = today.slice(0, 7);

const GOOD_A = 'c-good-a', GOOD_B = 'c-good-b', BAD = 'c-broken';
const ALL = [GOOD_A, GOOD_B, BAD];
const BAD_REST = ['2026-11-02', target]; // what the broken key really holds

for (const uid of ALL) {
  await put(`user:${uid}`, { displayName: uid, joinedDate: '2026-08-01' }, { n: uid, j: '2026-08-01' });
  // one closed day so nobody is filtered out as a spectator
  await put(`completion:${uid}:${target}`, { completedRuns: 2, requiredRuns: 15, done: false, completedAt: null }, { c: 2, r: 15, d: false });
  await put(`vault:${uid}`, { shield: true, shieldDays: [] }, { f: 0 });
}
await put(`rest:${GOOD_A}`, []);
await put(`rest:${GOOD_B}`, []);
await putWithBom(`rest:${BAD}`, BAD_REST);

const beforeBad = await getRaw(`rest:${BAD}`);
console.log(`seeded. broken key starts with BOM: ${beforeBad !== null && beforeBad.includes('\uFEFF')}\n`);

const vars = Object.fromEntries((await fsp.readFile(path.join(CWD, '.dev.vars'), 'utf8'))
  .split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const body = b64url(Buffer.from(JSON.stringify({ uid: ADMIN, name: 'Rauder', admin: true, exp: Math.floor(Date.now() / 1000) + 3600 })));
const token = `${body}.${b64url(crypto.createHmac('sha256', vars.SESSION_SECRET).update(body).digest())}`;

const dev = spawn('cmd.exe', ['/c', 'npx', 'wrangler', 'dev', '--local', '--port', String(PORT)], { cwd: CWD, windowsHide: true });
let log = ''; dev.stdout.on('data', (b) => { log += b; }); dev.stderr.on('data', (b) => { log += b; });
let up = false;
for (let i = 0; i < 60; i++) {
  try { await fetch(`http://127.0.0.1:${PORT}/api/playlist`); up = true; break; } catch { await new Promise((r) => setTimeout(r, 1000)); }
}
if (!up) { console.log('dev server never came up:\n' + log.slice(-1500)); dev.kill(); process.exit(1); }

const call = async (p, method = 'GET') => {
  const r = await fetch(`http://127.0.0.1:${PORT}${p}`, { method, headers: { Authorization: `Bearer ${token}`, Origin: 'http://localhost:8080' } });
  let b = null; try { b = await r.json(); } catch {}
  return { status: r.status, body: b };
};

const checks = [];
const check = (name, ok, detail) => { checks.push(ok); console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  ' + detail : ''}`); };

const group = await call(`/api/group?month=${month}`);
const names = ((group.body && group.body.players) || []).map((p) => p.displayName);
check('the leaderboard still answers', group.status === 200, `status ${group.status}`);
check('the players with good documents are on it', names.includes(GOOD_A) && names.includes(GOOD_B), `[${names.join(', ')}]`);
check('the player with the broken document is still listed', names.includes(BAD));

const chains = await call('/api/chains');
check('the chain still answers', chains.status === 200, `status ${chains.status}`);

const sweep = await call('/api/admin/shield-sweep', 'POST');
const absorbed = (sweep.body && sweep.body.absorbed) || [];
check('the sweep runs past the broken document', sweep.status === 200, `status ${sweep.status}`);
check('it still absorbs for the players it can read', absorbed.includes(GOOD_A) && absorbed.includes(GOOD_B), `absorbed [${absorbed.join(', ')}]`);
check('it does NOT touch the player it cannot read', !absorbed.includes(BAD));

const afterBad = await getRaw(`rest:${BAD}`);
check('the broken document was left exactly as it was', afterBad === beforeBad);
const badVault = await getRaw(`vault:${BAD}`);
check('their shield was not spent', badVault !== null && badVault.includes('"shield":true'));

dev.kill();
for (const uid of ALL) {
  for (const k of [`user:${uid}`, `rest:${uid}`, `vault:${uid}`, `completion:${uid}:${target}`]) {
    try { await wrangler(['kv', 'key', 'delete', k, '--namespace-id', NS, '--local']); } catch {}
  }
}
const pass = checks.every(Boolean);
console.log(`\n${pass ? 'ALL PASS' : 'SOMETHING FAILED'}`);
process.exit(pass ? 0 : 1);
