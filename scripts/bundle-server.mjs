// Bundles the broker + inbox into one dist-server/server.mjs for the container.
// node: built-ins stay external; no other runtime dependency ships.
import { build } from 'esbuild';
import fs from 'node:fs';

const { version } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
await build({
  entryPoints: ['server/main.ts'],
  outfile: 'dist-server/server.mjs',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  legalComments: 'none',
  define: { __SERVER_VERSION__: JSON.stringify(version) },
  // broker.ts derives __dirname from import.meta.url; keep require() usable for node:sqlite.
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log(`dist-server/server.mjs v${version}`);
