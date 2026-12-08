// The "previous release" on the fake container: a tiny broker that reports the old version.
import http from 'node:http';
http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x').pathname;
  const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u === '/api/health') return send(200, { ok: true, version: process.env.OLD_VERSION ?? '0.1.0' });
  if (u === '/api/auth/state') return send(200, { available: false, inbox: false });
  send(404, { error: 'not_found' });
}).listen(Number(process.env.PORT), process.env.BROKER_BIND ?? '127.0.0.1');
