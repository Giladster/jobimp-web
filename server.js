// Runs JobImp as one plain Node server (for Google Cloud Run, or any server).
// Same files as on Vercel: index.html + app.js for the page, api/*.js for the backend.
// The admin site uses the same file (Dockerfile.admin copies it next to admin/).
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = __dirname;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.json': 'application/json', '.webmanifest': 'application/manifest+json' };
// Only these root files are public (never server code, package files or settings).
const PRIVATE = new Set(['server.js', 'package.json', 'package-lock.json', 'vercel.json', 'Dockerfile']);
// Extra headers for every reply, from this folder's vercel.json (the admin site uses them).
let EXTRA = {};
try { for (const h of JSON.parse(fs.readFileSync(path.join(ROOT, 'vercel.json'), 'utf8')).headers || []) if (h.source === '/(.*)') for (const x of h.headers) EXTRA[x.key] = x.value; } catch {}
const routes = {};
for (const f of fs.readdirSync(path.join(ROOT, 'api'))) if (f.endsWith('.js')) routes['/api/' + f.slice(0, -3)] = path.join(ROOT, 'api', f);

// Read the request body like Vercel does: JSON -> object, form -> object, text -> string.
function readBody(req) {
  return new Promise(ok => {
    if (req.method === 'GET' || req.method === 'HEAD') return ok(undefined);
    const parts = []; let size = 0;
    req.on('data', c => { size += c.length; if (size <= 5e6) parts.push(c); });
    req.on('end', () => {
      const raw = Buffer.concat(parts), type = String(req.headers['content-type'] || '');
      if (!raw.length) return ok(undefined);
      if (type.includes('application/json')) { try { return ok(JSON.parse(raw.toString('utf8'))); } catch { return ok(raw.toString('utf8')); } }
      if (type.includes('application/x-www-form-urlencoded')) return ok(Object.fromEntries(new URLSearchParams(raw.toString('utf8'))));
      if (type.startsWith('text/')) return ok(raw.toString('utf8'));
      ok(raw);
    });
    req.on('error', () => ok(undefined));
  });
}

// Add the small helpers the api files use (res.status().json(), res.send()).
function helpers(res) {
  res.status = code => { res.statusCode = code; return res; };
  res.json = obj => { if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8'); res.end(JSON.stringify(obj)); return res; };
  res.send = data => {
    if (data === undefined || data === null) { res.end(); return res; }
    if (Buffer.isBuffer(data) || typeof data === 'string') { res.end(data); return res; }
    return res.json(data);
  };
  res.redirect = (a, b) => { const [code, to] = typeof a === 'number' ? [a, b] : [307, a]; res.statusCode = code; res.setHeader('Location', to); res.end(); return res; };
  return res;
}

function serveFile(req, res, pathname) {
  const name = pathname === '/' ? 'index.html' : decodeURIComponent(pathname.slice(1));
  const ext = path.extname(name);
  if (name.includes('/') || name.startsWith('.') || PRIVATE.has(name) || !TYPES[ext]) return notFound(res);
  const file = path.join(ROOT, name);
  fs.stat(file, (e, st) => {
    if (e || !st.isFile()) return notFound(res);
    res.writeHead(200, { 'Content-Type': TYPES[ext], 'Content-Length': st.size, 'Cache-Control': 'public, max-age=0, must-revalidate' });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}
function notFound(res) { res.statusCode = 404; res.setHeader('Content-Type', 'text/plain'); res.end('Not found'); }

const server = http.createServer(async (req, res) => {
  for (const k in EXTRA) res.setHeader(k, EXTRA[k]);
  try {
    const url = new URL(req.url, 'http://x');
    let p = url.pathname.replace(/\/+$/, '') || '/';
    if (p === '/admin' || p.startsWith('/admin/')) { res.statusCode = 307; res.setHeader('Location', '/'); return res.end(); }
    if (p.startsWith('/api/')) {
      p = p.replace(/\.js$/, '');
      const file = routes[p];
      if (!file) return notFound(res);
      req.query = Object.fromEntries(url.searchParams);
      req.body = await readBody(req);
      helpers(res);
      return await require(file)(req, res);
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.statusCode = 405; return res.end(); }
    serveFile(req, res, p);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) { res.statusCode = 500; res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify({ error: 'Something went wrong on the server.' })); }
  }
});
server.requestTimeout = 0;
server.listen(Number(process.env.PORT) || 8080, () => console.log('JobImp listening on', server.address().port));
