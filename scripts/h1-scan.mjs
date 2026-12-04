// H1 scan: added lines only. Fails on private addresses, internal hostnames, secrets and
// forbidden name tokens (kept here only as salted hashes, never in plain text).
//
//   node scripts/h1-scan.mjs [--base <ref>] [--pr-body <file>] [--no-artifacts]
//
// Scans: `git diff -U0 <base>...HEAD` added lines, commit messages in <base>..HEAD,
// an optional PR body file, and the built server bundle. Prints rule + location, never the match.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const args = process.argv.slice(2);
const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
const base = opt('--base') ?? process.env.H1_BASE ?? 'origin/main';
const prBody = opt('--pr-body');
const artifacts = !args.includes('--no-artifacts');

const SALT = 'h1-scan-v1';
const NAME_HASHES = new Set([
  '6a630d9060ddb46b1506be1a891c1b515718b5e0ff1e32a84734810426a916d9',
  'd950dc02fa9a9c1f5ef3722a2bf5eac516a6a353037d4e81c9b32ebf2ab0bddf',
  '2dc8d3975d70d07e1e6ac7571691fec04527ae640a7518ec94d9831b94d57bfd',
  'a3776090169cf76c39213a618f915b666c8a7bd820eed75079e1ed61fca43097',
  '6a2c57602d691e6e7cf6bd9d5197b1a63e86b25d40cd8bae23572c8f03131b6c',
  '58038c1401a2f9d0a66967755518cc58bc2c6343deb5f4f7ff3773a0349ed476',
]);
const hash = (t) => createHash('sha256').update(`${SALT}:${t}`).digest('hex');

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
  for (const tok of line.toLowerCase().match(/[a-z0-9]+/g) ?? []) {
    if (NAME_HASHES.has(hash(tok))) { findings.push(`forbidden-name ${where}`); break; }
  }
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
