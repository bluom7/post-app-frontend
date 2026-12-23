const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');
const { promisify } = require('util');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.resolve(__dirname);
const INDEX_FILE = path.join(ROOT, 'index.html');
const ACCOUNT_SETTINGS_FILE = path.join(ROOT, 'account-settings.js');
const VIDEO_PRELOAD_GUARD = Buffer.from(
  '<script>(function(){if(!window.React)return;var createElement=React.createElement;React.createElement=function(type,props){var args=Array.prototype.slice.call(arguments);if(type==="video"){var src=props&&props.src;var remote=typeof src==="string"&&(src.indexOf("https://")===0||src.indexOf("http://")===0);if(remote&&!(props&&Object.prototype.hasOwnProperty.call(props,"preload"))){args[1]=Object.assign({},props,{preload:"none"});}}return createElement.apply(this,args);};})();</script>'
);
const HEAD_CLOSE = Buffer.from('</head>');
const ACCOUNT_SETTINGS_SCRIPT = Buffer.from('<script src="/account-settings.js" defer></script>');

const mime = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.xml': 'application/xml; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.mp4': 'video/mp4',
  '.wasm': 'application/wasm',
};
const COMPRESSIBLE = new Set(['.html', '.js', '.css', '.json', '.webmanifest', '.txt', '.xml', '.svg']);
// Server code and config live in the same folder as the site: never hand them out.
const PRIVATE_NAMES = new Set(['server.js', 'server.py', 'package.json', 'package-lock.json', 'yarn.lock', 'requirements.txt', 'render.yaml', 'dockerfile', 'node_modules']);
const PRIVATE_EXTS = new Set(['.py', '.env', '.log', '.md', '.sh', '.yml', '.yaml', '.toml', '.lock', '.pem', '.key', '.bak']);
const NO_CACHE_FILES = new Set(['index.html', 'sw.js', 'account-settings.js']);
const LONG_CACHE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.svg', '.webp', '.ico', '.woff', '.woff2']);
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'SAMEORIGIN',                       // no other site can put Post inside a frame (clickjacking)
  'Referrer-Policy': 'strict-origin-when-cross-origin',
  'Strict-Transport-Security': 'max-age=31536000',       // always HTTPS
};

function resolveRequestPath(requestUrl) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl || '/', 'http://localhost').pathname);
  } catch {
    return null;
  }
  if (pathname.includes('\0')) return null;   // fs.readFile throws on this and would stop the whole server
  const relativePath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const filePath = path.resolve(ROOT, relativePath);
  if (filePath !== ROOT && !filePath.startsWith(ROOT + path.sep)) return null;
  return filePath;
}

function isPrivate(filePath) {
  const parts = path.relative(ROOT, filePath).split(path.sep);
  return parts.some((part) => {
    const name = part.toLowerCase();
    if (name === '.well-known') return false;   // needed for Android app links / iOS universal links
    return name.startsWith('.') || PRIVATE_NAMES.has(name) || PRIVATE_EXTS.has(path.extname(name));
  });
}

const gzip = promisify(zlib.gzip);
const brotli = promisify(zlib.brotliCompress);

// Files are kept in memory until they change on disk, so index.html (several MB) is
// read, prepared and compressed once, not on every visit.
const cache = new Map();

async function load(filePath) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile()) throw new Error('not a file');
  const addScript = filePath === INDEX_FILE && fs.existsSync(ACCOUNT_SETTINGS_FILE);
  const version = stat.mtimeMs + ':' + stat.size + ':' + addScript;
  const hit = cache.get(filePath);
  if (hit && hit.version === version) return hit.ready;

  const ready = fs.promises.readFile(filePath).then((data) => {
    let body = data;
    const headEnd = filePath === INDEX_FILE ? data.indexOf(HEAD_CLOSE) : -1;
    if (headEnd >= 0) {
      body = Buffer.concat([
        data.subarray(0, headEnd),
        VIDEO_PRELOAD_GUARD,
        addScript ? ACCOUNT_SETTINGS_SCRIPT : Buffer.alloc(0),
        data.subarray(headEnd),
      ]);
    }
    return { body, etag: crypto.createHash('sha1').update(body).digest('base64'), packed: {} };
  });
  cache.set(filePath, { version, ready });
  ready.catch(() => cache.delete(filePath));
  return ready;
}

// The promise itself is cached: many visitors arriving together share one compression job.
function pack(file, encoding) {
  if (!file.packed[encoding]) {
    file.packed[encoding] = encoding === 'br'
      ? brotli(file.body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } })
      : gzip(file.body);
  }
  return file.packed[encoding];
}

function sendText(req, res, status, text, extra = {}) {
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    ...extra,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(req.method === 'HEAD' ? undefined : text);
}

async function sendFile(req, res, filePath, fallbackToIndex = true) {
  const ext = path.extname(filePath).toLowerCase();
  const wellKnown = path.relative(ROOT, filePath).split(path.sep)[0] === '.well-known';
  let file;
  try {
    file = await load(filePath);
  } catch {
    // App routes fall back to index.html. A missing script / image / icon / app-link file is a real 404.
    if (!fallbackToIndex || filePath === INDEX_FILE || wellKnown || (mime[ext] && ext !== '.html')) {
      return sendText(req, res, 404, 'Not found');
    }
    return sendFile(req, res, INDEX_FILE, false);
  }

  const name = path.basename(filePath);
  let type = mime[ext] || 'application/octet-stream';
  if (name === 'apple-app-site-association') type = mime['.json'];   // iOS requires JSON, the file has no extension

  const headers = { ...SECURITY_HEADERS, 'Content-Type': type };
  if (NO_CACHE_FILES.has(name)) headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0';
  else {
    headers['Cache-Control'] = LONG_CACHE.has(ext) ? 'public, max-age=86400' : 'no-cache';
    headers.ETag = 'W/"' + file.etag + '"';
    if (req.headers['if-none-match'] === headers.ETag) {
      res.writeHead(304, headers);
      return res.end();
    }
  }

  let body = file.body;
  if (COMPRESSIBLE.has(ext) && body.length >= 1024) {
    headers.Vary = 'Accept-Encoding';
    const accepts = String(req.headers['accept-encoding'] || '');
    const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : '';
    if (encoding) {
      body = await pack(file, encoding);
      headers['Content-Encoding'] = encoding;
    }
  }
  headers['Content-Length'] = body.length;
  res.writeHead(200, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

const server = http.createServer((req, res) => {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendText(req, res, 405, 'Method not allowed', { Allow: 'GET, HEAD' });
  }
  const filePath = resolveRequestPath(req.url);
  if (!filePath) return sendText(req, res, 400, 'Invalid path');
  if (isPrivate(filePath)) return sendText(req, res, 404, 'Not found');
  // one bad request must never stop the whole server
  sendFile(req, res, filePath).catch((err) => {
    console.error('Request failed:', req.url, err);
    if (!res.headersSent) sendText(req, res, 500, 'Something went wrong');
    else res.destroy();
  });
});

server.listen(PORT, () => {
  console.log('Frontend running on port ' + PORT);
  load(INDEX_FILE).then((file) => pack(file, 'br')).catch(() => {});   // first visitor does not wait
});

// Render sends SIGTERM on every deploy: finish requests in progress, then exit.
process.on('SIGTERM', () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10000).unref();
});
