// Checks that every document in the KV namespace is still valid JSON.
//
// Why this exists: on 2026-12-13 two keys were written by hand from PowerShell
// with `Set-Content -Encoding utf8`, which prepends a UTF-8 BOM. KV stores the
// bytes exactly as given, and `get(key, 'json')` throws on them, so one bad
// document took the leaderboard and the chain down for the whole group for
// eighteen hours. The worker now reads other people's documents defensively,
// but a broken document is still broken: this finds it.
//
//   node tools/kv-check.mjs              # the remote (production) namespace
//   node tools/kv-check.mjs --local      # the local dev store
//
// Run it after ANY hand write to KV. To write by hand without a BOM:
//   [IO.File]::WriteAllText($p, $json, (New-Object Text.UTF8Encoding $false))
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const run = promisify(execFile);
const CWD = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NS = '5e52796995924648888ab8412642c103';
const WHERE = process.argv.includes('--local') ? '--local' : '--remote';
// every prefix the worker reads back with get(key, 'json')
const PREFIXES = ['user:', 'rest:', 'vault:', 'links:', 'pb:', 'completion:', 'chain:', 'trial:', 'gate:', 'roster:', 'flag:', 'config:', 'playlist', 'shieldused:'];

// wrangler prints notices and beta warnings before the payload, and the first
// remote call of a session can 401 while its token refreshes
async function wrangler(args) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { stdout } = await run('cmd.exe', ['/c', 'npx', 'wrangler', ...args], { cwd: CWD, windowsHide: true, maxBuffer: 128 * 1024 * 1024 });
      return stdout;
    } catch (err) { if (attempt) throw err; }
  }
}
const payload = (out, open) => {
  const i = out.indexOf(open);
  if (i === -1) throw new Error(`wrangler returned no ${open} payload`);
  return JSON.parse(out.slice(i));
};

let checked = 0;
const broken = [];
for (const prefix of PREFIXES) {
  const keys = payload(await wrangler(['kv', 'key', 'list', '--prefix', prefix, '--namespace-id', NS, WHERE]), '[').map((k) => k.name);
  // the bulk endpoint takes at most 100 keys per call
  for (let i = 0; i < keys.length; i += 100) {
    const chunk = keys.slice(i, i + 100);
    const file = path.join(os.tmpdir(), `kv-check-${process.pid}-${i}.json`);
    await fsp.writeFile(file, JSON.stringify(chunk), 'utf8');
    let got;
    try { got = payload(await wrangler(['kv', 'bulk', 'get', file, '--namespace-id', NS, WHERE]), '{'); }
    finally { await fsp.rm(file, { force: true }); }
    for (const key of chunk) {
      const value = got[key];
      checked++;
      if (value == null || typeof value !== 'string') continue; // absent, or already decoded for us
      // parse the raw string: trimming it first is what hid the BOM last time
      if (value.charCodeAt(0) === 0xFEFF) { broken.push(`${key}  starts with a UTF-8 BOM`); continue; }
      try { JSON.parse(value); } catch (err) { broken.push(`${key}  ${err.message.slice(0, 70)}`); }
    }
  }
  process.stdout.write(`${prefix}${keys.length} `);
}

console.log(`\n\nchecked ${checked} documents in the ${WHERE.slice(2)} namespace`);
if (broken.length) {
  console.log('BROKEN:\n  ' + broken.join('\n  '));
  process.exit(1);
}
console.log('every document parses');
