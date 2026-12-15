// What the Streak Shield covers, end to end: seeds shield holders in a LOCAL
// KV store, runs the real /api/admin/shield-sweep against a local copy of the
// worker, and checks whose shield was spent. Nothing here touches production.
//
//   node tools/test-shield-sweep.mjs
//
// One at a time: `wrangler dev --local` holds the local KV sqlite file, so a
// second test started straight after this one cannot seed and dies silently.
//
// The rule it pins down (changed 2026-12-13): the shield absorbs any day the
// player did not close, a half-played one included. Only a day they closed
// themselves, and a day already marked as rest, are left alone.
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = 8791;
const NS = '5e52796995924648888ab8412642c103';
const ADMIN = '614861553790877709';

const enc = new TextEncoder();
const b64url = (buf) => Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
function signToken(payload, secret) {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  const sig = crypto.createHmac('sha256', secret).update(body).digest();
  return `${body}.${b64url(sig)}`;
}

const wrangler = (args) => run('cmd.exe', ['/c', 'npx', 'wrangler', ...args], { cwd: CWD, windowsHide: true, maxBuffer: 32 * 1024 * 1024 });
const put = async (key, value) => {
  const f = path.join(process.env.TEMP, `seed-${crypto.randomUUID()}.json`);
  await fsp.writeFile(f, JSON.stringify(value), 'utf8');
  try { await wrangler(['kv', 'key', 'put', key, '--path', f, '--namespace-id', NS, '--local']); }
  finally { await fsp.rm(f, { force: true }); }
};
const get = async (key) => {
  try {
    const { stdout } = await wrangler(['kv', 'key', 'get', key, '--namespace-id', NS, '--local']);
    const i = Math.min(...['[', '{'].map((c) => { const k = stdout.indexOf(c); return k === -1 ? Infinity : k; }));
    return i === Infinity ? null : JSON.parse(stdout.slice(i));
  } catch { return null; }
};

// group day in Denver, same as the worker computes it
const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Denver' });
const d = new Date(today + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1);
const target = d.toISOString().slice(0, 10);
console.log(`local today=${today}  sweep target=${target}\n`);

// four shield holders, one per branch of the rule
const CASES = [
  { uid: 'test-zero',    name: 'Zero Runs',    rec: { completedRuns: 0, requiredRuns: 15, done: false, completedAt: null }, rest: [],        expect: true,  why: 'never showed up' },
  { uid: 'test-partial', name: 'Partial Day',  rec: { completedRuns: 13, requiredRuns: 15, done: false, completedAt: null }, rest: [],       expect: true,  why: 'played 13 of 15, the case we are fixing' },
  { uid: 'test-done',    name: 'Closed It',    rec: { completedRuns: 15, requiredRuns: 15, done: true, completedAt: Date.now() }, rest: [],  expect: false, why: 'closed the day themselves' },
  { uid: 'test-onrest',  name: 'Already Rest', rec: { completedRuns: 5, requiredRuns: 15, done: false, completedAt: null }, rest: [target], expect: false, why: 'the day is already a rest day' },
  { uid: 'test-norec',   name: 'No Record',    rec: null, rest: [],                                                                          expect: true,  why: 'no record at all is a miss' },
];

for (const c of CASES) {
  await put(`user:${c.uid}`, { displayName: c.name, joinedDate: '2026-08-01' });
  await put(`vault:${c.uid}`, { shield: true, shieldDays: [] });
  await put(`rest:${c.uid}`, c.rest);
  if (c.rec) await put(`completion:${c.uid}:${target}`, c.rec);
}
console.log('seeded local KV\n');

const vars = Object.fromEntries((await fsp.readFile(path.join(CWD, '.dev.vars'), 'utf8'))
  .split(/\r?\n/).filter((l) => l.includes('=')).map((l) => [l.slice(0, l.indexOf('=')).trim(), l.slice(l.indexOf('=') + 1).trim()]));
const token = signToken({ uid: ADMIN, name: 'Rauder', admin: true, exp: Math.floor(Date.now() / 1000) + 3600 }, vars.SESSION_SECRET);

const dev = spawn('cmd.exe', ['/c', 'npx', 'wrangler', 'dev', '--local', '--port', String(PORT)], { cwd: CWD, windowsHide: true });
let log = '';
dev.stdout.on('data', (b) => { log += b; });
dev.stderr.on('data', (b) => { log += b; });

const ready = async () => {
  for (let i = 0; i < 60; i++) {
    try { await fetch(`http://127.0.0.1:${PORT}/api/playlist`); return true; }
    catch { await new Promise((r) => setTimeout(r, 1000)); }
  }
  return false;
};
if (!(await ready())) { console.log('dev server never came up:\n' + log.slice(-1500)); dev.kill(); process.exit(1); }
console.log('local worker up\n');

const res = await fetch(`http://127.0.0.1:${PORT}/api/admin/shield-sweep`, {
  method: 'POST',
  headers: { Authorization: `Bearer ${token}`, Origin: 'http://localhost:8080' },
});
const body = await res.json();
console.log(`POST /api/admin/shield-sweep -> ${res.status} ${JSON.stringify(body)}\n`);

let pass = true;
for (const c of CASES) {
  const vault = await get(`vault:${c.uid}`);
  const rest = (await get(`rest:${c.uid}`)) || [];
  const fired = vault && vault.shield === false && (vault.shieldDays || []).includes(target) && rest.includes(target);
  const ok = fired === c.expect;
  if (!ok) pass = false;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${c.name.padEnd(13)} fired=${String(fired).padEnd(5)} expected=${String(c.expect).padEnd(5)}  ${c.why}`);
}

dev.kill();
// clean the test keys out of the local store
for (const c of CASES) {
  for (const k of [`user:${c.uid}`, `vault:${c.uid}`, `rest:${c.uid}`, `completion:${c.uid}:${target}`]) {
    try { await wrangler(['kv', 'key', 'delete', k, '--namespace-id', NS, '--local']); } catch {}
  }
}
console.log(`\n${pass ? 'ALL PASS' : 'SOMETHING FAILED'}`);
process.exit(pass ? 0 : 1);
