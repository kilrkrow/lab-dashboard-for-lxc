/**
 * Bundle entry for server.mjs. `node server.mjs inbox <cmd>` runs the inbox CLI;
 * anything else starts the existing broker unchanged.
 */
if (process.argv[2] === 'inbox') {
  const { runCli } = await import('./inbox/cli.js');
  process.exitCode = await runCli(process.argv.slice(3));
} else {
  await import('./broker.js');
}
export {};
