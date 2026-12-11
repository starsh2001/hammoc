import http from 'node:http';
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';

const docRoot = await fs.realpath(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../docs/manual-site'));
const options = { host: '0.0.0.0', port: 8766 };
for (let index = 2; index < process.argv.length; index += 1) {
  const argument = process.argv[index];
  const [flag, inlineValue] = argument.split('=', 2);
  if (flag !== '--host' && flag !== '--port') throw new Error('Usage: node scripts/serve-manual-site.mjs [--host HOST] [--port PORT]');
  const value = inlineValue ?? process.argv[++index];
  if (!value || value.startsWith('--')) throw new Error(`${flag} requires a value.`);
  if (flag === '--port') {
    const port = Number(value);
    if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Port must be between 1 and 65535.');
    options.port = port;
  } else options.host = value;
}

const mimeTypes = new Map(Object.entries({
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.vtt': 'text/vtt; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
}));

function withinRoot(candidate) {
  const relative = path.relative(docRoot, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function respond(request, response, status, message, headers = {}) {
  const body = Buffer.from(`${message}\n`);
  response.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, ...headers });
  response.end(request.method === 'HEAD' ? undefined : body);
}

function parseRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2]) || size === 0) return null;
  const first = match[1] ? Number(match[1]) : null;
  const last = match[2] ? Number(match[2]) : null;
  if ((first !== null && !Number.isSafeInteger(first)) || (last !== null && !Number.isSafeInteger(last))) return null;
  if (first === null) {
    if (last <= 0) return null;
    return { start: Math.max(0, size - last), end: size - 1 };
  }
  if (first >= size || (last !== null && last < first)) return null;
  return { start: first, end: Math.min(last ?? size - 1, size - 1) };
}

function rangeIsCurrent(ifRange, modifiedTime) {
  if (!ifRange) return true;
  // Unknown entity tags fall back to a complete response.
  if (ifRange.startsWith('"') || ifRange.startsWith('W/')) return false;
  const date = Date.parse(ifRange);
  return Number.isFinite(date) && date >= Math.floor(modifiedTime / 1000) * 1000;
}

const server = http.createServer(async (request, response) => {
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    respond(request, response, 405, 'Method not allowed.', { Allow: 'GET, HEAD' });
    return;
  }

  let decodedPath;
  try {
    decodedPath = decodeURIComponent(new URL(request.url, 'http://preview.local').pathname);
  } catch {
    respond(request, response, 400, 'Invalid request path.');
    return;
  }
  // Backslashes and colons have special filesystem meanings on Windows.
  if (!decodedPath.startsWith('/') || /[\0\\:]/.test(decodedPath)) {
    respond(request, response, 400, 'Invalid request path.');
    return;
  }
  const requestedFile = path.resolve(docRoot, `.${decodedPath}`);
  if (!withinRoot(requestedFile)) {
    respond(request, response, 403, 'Path is outside the preview directory.');
    return;
  }

  let file;
  let stat;
  try {
    file = await fs.realpath(requestedFile);
    if (!withinRoot(file)) {
      respond(request, response, 403, 'Path is outside the preview directory.');
      return;
    }
    stat = await fs.stat(file);
    if (stat.isDirectory()) {
      file = await fs.realpath(path.join(file, 'index.html'));
      if (!withinRoot(file)) {
        respond(request, response, 403, 'Path is outside the preview directory.');
        return;
      }
      stat = await fs.stat(file);
    }
    if (!stat.isFile()) {
      respond(request, response, 404, 'File not found.');
      return;
    }
  } catch (error) {
    const status = error.code === 'ENOENT' || error.code === 'ENOTDIR' ? 404 : error.code === 'EACCES' || error.code === 'EPERM' ? 403 : 500;
    if (status === 500) console.error(`Preview HTTP error: ${error.code ?? 'filesystem error'}`);
    respond(request, response, status, status === 404 ? 'File not found.' : status === 403 ? 'File is not accessible.' : 'Unable to read file.');
    return;
  }

  const headers = {
    'Content-Type': mimeTypes.get(path.extname(file).toLowerCase()) ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Last-Modified': stat.mtime.toUTCString(),
    'Cache-Control': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
  };
  let range;
  if (request.headers.range && rangeIsCurrent(request.headers['if-range'], stat.mtimeMs)) {
    range = parseRange(request.headers.range, stat.size);
    if (!range) {
      respond(request, response, 416, 'Requested range is not satisfiable.', { ...headers, 'Content-Type': 'text/plain; charset=utf-8', 'Content-Range': `bytes */${stat.size}` });
      return;
    }
    headers['Content-Range'] = `bytes ${range.start}-${range.end}/${stat.size}`;
  }
  headers['Content-Length'] = range ? range.end - range.start + 1 : stat.size;
  response.writeHead(range ? 206 : 200, headers);
  if (request.method === 'HEAD' || stat.size === 0) {
    response.end();
    return;
  }
  try {
    await pipeline(createReadStream(file, range ?? {}), response);
  } catch (error) {
    // Browsers regularly cancel video downloads when seeking or navigating.
    if (!request.aborted && error.code !== 'ECONNRESET' && error.code !== 'ERR_STREAM_PREMATURE_CLOSE') {
      console.error(`Preview HTTP stream error: ${error.code ?? 'stream error'}`);
    }
  }
});

server.on('error', error => {
  console.error(`Preview server error: ${error.code ?? error.message}`);
  process.exitCode = 1;
});
server.listen(options.port, options.host, () => {
  const displayHost = options.host.includes(':') ? `[${options.host}]` : options.host;
  console.log(`Hammoc manual preview: http://${displayHost}:${options.port}/`);
});
