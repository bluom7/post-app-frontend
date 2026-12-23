const http = require('http');
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { URL } = require('url');

const PORT = Number(process.env.PORT) || 3000;
const ROOT = path.resolve(__dirname);
const INDEX_FILE = path.join(ROOT, 'index.html');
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

// index.html is several MB: compress once, reuse until the file content changes.
const compressed = new Map();
function compress(key, body, encoding, done) {
  const cacheKey = encoding + ':' + key;
  const hit = compressed.get(cacheKey);
  if (hit && hit.body.equals(body)) return done(null, hit.out);
  const finish = (err, out) => {
    if (!err) compressed.set(cacheKey, { body, out });
    done(err, out);
  };
  if (encoding === 'br') {
    zlib.brotliCompress(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 5 } }, finish);
  } else {
    zlib.gzip(body, finish);
  }
}

function send(req, res, status, headers, body, filePath) {
  const accepts = String(req.headers['accept-encoding'] || '');
  const encoding = /\bbr\b/.test(accepts) ? 'br' : /\bgzip\b/.test(accepts) ? 'gzip' : '';
  const finish = (out, used) => {
    if (used) headers['Content-Encoding'] = used;
    headers['Content-Length'] = out.length;
    res.writeHead(status, headers);
    res.end(req.method === 'HEAD' ? undefined : out);
  };
  if (!filePath || !COMPRESSIBLE.has(path.extname(filePath).toLowerCase()) || body.length < 1024) return finish(body);
  headers.Vary = 'Accept-Encoding';
  if (!encoding) return finish(body);
  compress(filePath, body, encoding, (err, out) => (err ? finish(body) : finish(out, encoding)));
}

function notFound(req, res) {
  send(req, res, 404, { 'Content-Type': 'text/plain; charset=utf-8' }, Buffer.from('Not found'));
}

function sendFile(req, res, filePath, fallbackToIndex = true) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      // App routes fall back to index.html. A missing script / image / icon must be a real 404.
      const ext = path.extname(filePath).toLowerCase();
      if (!fallbackToIndex || filePath === INDEX_FILE || (mime[ext] && ext !== '.html')) return notFound(req, res);
      return sendFile(req, res, INDEX_FILE, false);
    }
    const headers = {
      'Content-Type': mime[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
    };
    if (NO_CACHE_FILES.has(path.basename(filePath))) headers['Cache-Control'] = 'no-store, no-cache, must-revalidate, max-age=0';
    let body = data;
    if (filePath === INDEX_FILE) {
      const headEnd = data.indexOf(HEAD_CLOSE);
      if (headEnd >= 0) {
        body = Buffer.concat([data.subarray(0, headEnd), VIDEO_PRELOAD_GUARD, ACCOUNT_SETTINGS_SCRIPT, data.subarray(headEnd)]);
      }
    }
    send(req, res, 200, headers, body, filePath);
  });
}

http.createServer((req, res) => {
  const filePath = resolveRequestPath(req.url);
  if (!filePath) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Invalid path');
    return;
  }
  if (isPrivate(filePath)) return notFound(req, res);
  sendFile(req, res, filePath);
}).listen(PORT, () => console.log('Frontend running on port ' + PORT));
