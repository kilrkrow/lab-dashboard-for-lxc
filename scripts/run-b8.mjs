// Runs the B8 deploy rehearsal (POSIX sh, fake systemctl). It needs a POSIX shell, so it is
// skipped with a notice on Windows (deploy.ps1 runs `npm run check` there); CI always runs it.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform === 'win32') {
  console.log('B8 skipped on Windows (needs a POSIX shell); it runs in CI on every PR.');
  process.exit(0);
}
const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'lxc', 'b8-deploy.test.sh');
const r = spawnSync('sh', [script], { stdio: 'inherit' });
process.exit(r.status ?? 1);
