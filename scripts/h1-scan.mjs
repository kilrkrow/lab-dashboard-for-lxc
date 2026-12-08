// H1 scan: added lines only. Fails on private addresses, internal hostnames, secrets and
// forbidden name tokens (supplied at run time, never stored in the repo; see below).
//
//   node scripts/h1-scan.mjs [--base <ref>] [--pr-body <file>] [--no-artifacts]
//
// Scans: `git diff -U0 <base>...HEAD` added lines, commit messages in <base>..HEAD,
// an optional PR body file, and the built server bundle. Prints rule + location, never the match.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const base = opt('--base') ?? process.env.H1_BASE ?? 'origin/main';
const prBody = opt('--pr-body');
const artifacts = !args.includes('--no-artifacts');

// Forbidden name tokens are NOT stored in this public repo, not even hashed (a public salt makes
// hashes reversible). They come from the H1_NAMES secret (comma or newline separated) or a local
// untracked file named by H1_NAMES_FILE. Without either, the name rule is skipped with a notice;
// set H1_REQUIRE_NAMES=1 to fail instead. Matches are never printed.
function loadNames() {
  let raw = process.env.H1_NAMES ?? '';
  const f = process.env.H1_NAMES_FILE;
  if (!raw && f) {
    try { raw = fs.readFileSync(f, 'utf8'); } catch { console.error('H1 scan: H1_NAMES_FILE could not be read'); process.exit(2); }
  }
  return new Set(raw.split(/[\s,]+/).map((s) => s.trim().toLowerCase()).filter((s) => /^[a-z0-9]{3,}$/.test(s)));
}
const NAMES = loadNames();
if (NAMES.size === 0) {
  const msg = 'H1 scan: name rule SKIPPED (no H1_NAMES secret or H1_NAMES_FILE); other rules still run';
  if (process.env.H1_REQUIRE_NAMES === '1') { console.error(msg.replace('SKIPPED', 'REQUIRED but missing')); process.exit(2); }
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${msg}` : msg);
}
const nameHit = (line) => {
  const low = line.toLowerCase();
  const toks = new Set(low.match(/[a-z0-9]+/g) ?? []);
  for (const n of NAMES) if (toks.has(n) || (n.length >= 5 && low.includes(n))) return true;
  return false;
};

const RULES = [
  ['rfc1918', /\b(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168)\.\d{1,3}\.\d{1,3}\b/],
  ['internal-hostname', /\b[a-z0-9][a-z0-9-]*\.(?:lan|local|internal|home\.arpa)\b/i],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['token-literal', /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abp]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/],
  // env-file style assignment (KEY=value at line start) with a literal value
  ['env-secret', /^\s*(?:export\s+)?[A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|PRIVATE_KEY)=["']?[^\s"'$<{`]{8,}/],
];
const NAME_ONLY = new Set(['private-key', 'token-literal', 'env-secret']);

const findings = [];
function scanLine(where, line, { namesOnly = false } = {}) {
  for (const [rule, re] of RULES) {
    if (namesOnly && !NAME_ONLY.has(rule)) continue;
    if (re.test(line)) findings.push(`${rule} ${where}`);
  }
  if (nameHit(line)) findings.push(`forbidden-name ${where}`);
}

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', maxBuffer: 64 << 20 });

// 1. Added lines.
let file = '?', lineNo = 0, added = 0;
for (const l of git('diff', '-U0', '--no-color', `${base}...HEAD`).split('\n')) {
  if (l.startsWith('+++ ')) { file = l.slice(6); continue; }
  const h = l.match(/^@@ -\S+ \+(\d+)/);
  if (h) { lineNo = Number(h[1]); continue; }
  if (l.startsWith('+')) { added++; scanLine(`${file}:${lineNo}`, l.slice(1)); lineNo++; }
}

// 2. Commit messages and authors.
for (const c of git('log', '--format=%H%x00%an <%ae>%x00%B%x01', `${base}..HEAD`).split('\x01')) {
  const [sha, author, body] = c.trim().split('\x00');
  if (!sha) continue;
  scanLine(`commit ${sha.slice(0, 8)} author`, author ?? '');
  (body ?? '').split('\n').forEach((l, i) => scanLine(`commit ${sha.slice(0, 8)} msg:${i + 1}`, l));
}

// 3. PR body.
if (prBody) fs.readFileSync(prBody, 'utf8').split('\n').forEach((l, i) => scanLine(`pr-body:${i + 1}`, l));

// 4. Built artifact (names and secrets only: the bundle carries pre-existing broker code).
if (artifacts && fs.existsSync('dist-server/server.mjs')) {
  fs.readFileSync('dist-server/server.mjs', 'utf8').split('\n').forEach((l, i) => scanLine(`dist-server/server.mjs:${i + 1}`, l, { namesOnly: true }));
}

console.log(`H1 scan: ${added} added lines vs ${base}; ${findings.length} finding(s)`);
for (const f of findings) console.log(`  ${f}`);
process.exit(findings.length ? 1 : 0);
