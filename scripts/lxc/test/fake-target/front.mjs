// Stand-in for nginx: serves FAKE_WWW on FRONT_PORT and proxies /api to the broker on BROKER_PORT.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
const www = process.env.FAKE_WWW;
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  if (url.pathname.startsWith('/api/')) {
    const p = http.request({ host: '127.0.0.1', port: Number(process.env.BROKER_PORT), path: req.url, method: req.method, headers: req.headers }, (r) => { res.writeHead(r.statusCode, r.headers); r.pipe(res); });
    p.on('error', () => { res.writeHead(502); res.end('bad gateway'); });
    req.pipe(p);
    return;
  }
  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const f = path.join(www, path.normalize(rel).replace(/^(\.\.[/\\])+/, ''));
  fs.readFile(f, (e, b) => {
    if (e) { res.writeHead(404); res.end('not found'); return; }
    res.writeHead(200, { 'content-type': types[path.extname(f)] ?? 'application/octet-stream' }); res.end(b);
  });
}).listen(Number(process.env.FRONT_PORT), '127.0.0.1');
