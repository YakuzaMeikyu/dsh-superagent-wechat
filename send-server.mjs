import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
const DEFAULT_CLAWBOT_DIR = process.env.DSH_WECHAT_CLAWBOT_DIR || path.join(process.env.HOME || os.homedir(), '.dsh', 'wechat-clawbot');
if (!process.env.DSH_WECHAT_QUEUE_FILE) {
  process.env.DSH_WECHAT_QUEUE_FILE = path.join(DEFAULT_CLAWBOT_DIR, 'send-queue-http.json');
}
const { sendWechatText, sendWechatImage, sendWechatFile, isWechatLinked, getWechatOutboundStatus } = await import('./index.js');

const DEFAULT_HOST = '0.0.0.0';
const DEFAULT_PORT = 19396;
const DEFAULT_TOKEN_FILE = path.join(DEFAULT_CLAWBOT_DIR, 'send-token');
const MAX_BODY_BYTES = 96 * 1024 * 1024;
const MAX_TEXT_CHARS = 20000;
const MAX_TEXT_CHUNK_CHARS = 3000;
const MAX_IMAGES = 20;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_TOTAL_IMAGE_BYTES = 16 * 1024 * 1024;
const MAX_FILES = 4;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_FILE_BYTES = 64 * 1024 * 1024;

class RequestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function resolveToken() {
  const envToken = typeof process.env.DSH_WECHAT_SEND_TOKEN === 'string' ? process.env.DSH_WECHAT_SEND_TOKEN.trim() : '';
  if (envToken) return envToken;
  const tokenFile = process.env.DSH_WECHAT_SEND_TOKEN_FILE || DEFAULT_TOKEN_FILE;
  try {
    const existing = fs.readFileSync(tokenFile, 'utf8').trim();
    if (existing) {
      try { fs.chmodSync(tokenFile, 0o600); } catch {}
      return existing;
    }
  } catch {}
  fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
  const token = crypto.randomBytes(32).toString('hex');
  const temp = `${tokenFile}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, token, { mode: 0o600 });
  fs.renameSync(temp, tokenFile);
  fs.chmodSync(tokenFile, 0o600);
  return token;
}

function tokenMatches(header, expected) {
  if (typeof header !== 'string') return false;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  if (!match) return false;
  const given = crypto.createHash('sha256').update(match[1]).digest();
  const wanted = crypto.createHash('sha256').update(expected).digest();
  return crypto.timingSafeEqual(given, wanted);
}

function scrub(text, token) {
  let value = String(text);
  if (token) value = value.split(token).join('[redacted]');
  return value.slice(0, 400);
}

function errorMessage(error, token) {
  return scrub(error instanceof Error ? error.message : error, token);
}

function sendJson(req, res, status, value) {
  if (res.writableEnded || res.destroyed) return;
  req.resume();
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (tooLarge) return;
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) {
        finish(reject, new RequestError(400, `request body exceeds ${MAX_BODY_BYTES} bytes`));
        return;
      }
      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        finish(reject, new RequestError(400, 'request body must be valid JSON'));
        return;
      }
      finish(resolve, payload);
    });
    req.on('error', () => {
      finish(reject, new RequestError(400, 'failed to read request body'));
    });
    req.on('aborted', () => {
      finish(reject, new RequestError(400, 'request body was aborted'));
    });
  });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function decodeImageData(data, index) {
  if (typeof data !== 'string' || data.length === 0) {
    throw new RequestError(400, `image ${index} data must be a non-empty base64 string`);
  }
  if (data.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw new RequestError(400, `image ${index} data must be standard base64`);
  }
  if (Math.floor((data.length * 3) / 4) - 2 > MAX_IMAGE_BYTES) {
    throw new RequestError(400, `image ${index} exceeds ${MAX_IMAGE_BYTES} bytes`);
  }
  const decoded = Buffer.from(data, 'base64');
  if (decoded.length === 0) {
    throw new RequestError(400, `image ${index} data is empty`);
  }
  if (decoded.length > MAX_IMAGE_BYTES) {
    throw new RequestError(400, `image ${index} exceeds ${MAX_IMAGE_BYTES} bytes`);
  }
  return decoded;
}

function decodeFileData(data, index) {
  if (typeof data !== 'string' || data.length === 0) {
    throw new RequestError(400, `file ${index} data must be a non-empty base64 string`);
  }
  if (data.length % 4 !== 0 || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)) {
    throw new RequestError(400, `file ${index} data must be standard base64`);
  }
  if (Math.floor((data.length * 3) / 4) - 2 > MAX_FILE_BYTES) {
    throw new RequestError(400, `file ${index} exceeds ${MAX_FILE_BYTES} bytes`);
  }
  const decoded = Buffer.from(data, 'base64');
  if (decoded.length === 0) {
    throw new RequestError(400, `file ${index} data is empty`);
  }
  if (decoded.length > MAX_FILE_BYTES) {
    throw new RequestError(400, `file ${index} exceeds ${MAX_FILE_BYTES} bytes`);
  }
  return decoded;
}

function safeFileName(value, label) {
  if (typeof value !== 'string') throw new RequestError(400, `file ${label} filename must be a string`);
  if (value.length > 255) throw new RequestError(400, `file ${label} filename is too long`);
  const name = path.basename(value.replace(/\\/g, '/')).trim();
  if (!name || name === '.' || name === '..') {
    throw new RequestError(400, `file ${label} filename must be a non-empty file name`);
  }
  return name;
}

function validatePayload(payload) {
  if (!isPlainObject(payload)) {
    throw new RequestError(400, 'request body must be a JSON object');
  }
  let text = '';
  if (payload.text !== undefined) {
    if (typeof payload.text !== 'string') throw new RequestError(400, 'text must be a string');
    if (payload.text.length > MAX_TEXT_CHARS) {
      throw new RequestError(400, `text exceeds ${MAX_TEXT_CHARS} characters`);
    }
    text = payload.text;
  }
  const images = [];
  let totalBytes = 0;
  if (payload.images !== undefined) {
    if (!Array.isArray(payload.images)) throw new RequestError(400, 'images must be an array');
    if (payload.images.length > MAX_IMAGES) {
      throw new RequestError(400, `images exceeds ${MAX_IMAGES} items`);
    }
    for (let i = 0; i < payload.images.length; i += 1) {
      const item = payload.images[i];
      const label = i + 1;
      if (!isPlainObject(item)) throw new RequestError(400, `image ${label} must be an object`);
      if (item.filename !== undefined) {
        if (typeof item.filename !== 'string') throw new RequestError(400, `image ${label} filename must be a string`);
        if (item.filename.length > 255) throw new RequestError(400, `image ${label} filename is too long`);
      }
      if (item.mimeType !== undefined) {
        if (typeof item.mimeType !== 'string') throw new RequestError(400, `image ${label} mimeType must be a string`);
        if (item.mimeType.length > 100) throw new RequestError(400, `image ${label} mimeType is too long`);
      }
      const buffer = decodeImageData(item.data, label);
      totalBytes += buffer.length;
      if (totalBytes > MAX_TOTAL_IMAGE_BYTES) {
        throw new RequestError(400, `images exceed ${MAX_TOTAL_IMAGE_BYTES} bytes total`);
      }
      images.push({
        buffer,
        filename: typeof item.filename === 'string' ? item.filename : `image-${label}`,
        mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'application/octet-stream'
      });
    }
  }
  const files = [];
  let totalFileBytes = 0;
  if (payload.files !== undefined) {
    if (!Array.isArray(payload.files)) throw new RequestError(400, 'files must be an array');
    if (payload.files.length > MAX_FILES) {
      throw new RequestError(400, `files exceeds ${MAX_FILES} items`);
    }
    for (let i = 0; i < payload.files.length; i += 1) {
      const item = payload.files[i];
      const label = i + 1;
      if (!isPlainObject(item)) throw new RequestError(400, `file ${label} must be an object`);
      const filename = safeFileName(item.filename, label);
      if (item.mimeType !== undefined) {
        if (typeof item.mimeType !== 'string') throw new RequestError(400, `file ${label} mimeType must be a string`);
        if (item.mimeType.length > 100) throw new RequestError(400, `file ${label} mimeType is too long`);
      }
      const buffer = decodeFileData(item.data, label);
      totalFileBytes += buffer.length;
      if (totalFileBytes > MAX_TOTAL_FILE_BYTES) {
        throw new RequestError(400, `files exceed ${MAX_TOTAL_FILE_BYTES} bytes total`);
      }
      files.push({
        buffer,
        filename,
        mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'application/octet-stream'
      });
    }
  }
  if (!text.trim() && images.length === 0 && files.length === 0) {
    throw new RequestError(400, 'request must include non-empty text, at least one image or at least one file');
  }
  return { text, images, files };
}

function findBreak(text, start, maxLength) {
  const limit = Math.min(text.length, start + maxLength);
  if (limit >= text.length) return text.length;
  const windowText = text.slice(start, limit);
  for (const separator of ['\n\n', '\n']) {
    const index = windowText.lastIndexOf(separator);
    if (index > 0) return start + index + separator.length;
  }
  return limit;
}

function splitText(text) {
  const chunks = [];
  let start = 0;
  while (start < text.length) {
    let end = findBreak(text, start, MAX_TEXT_CHUNK_CHARS);
    while (end > start && /\s/.test(text[end - 1])) end -= 1;
    const chunk = text.slice(start, end).trim();
    if (chunk) chunks.push(chunk);
    start = findBreak(text, start, MAX_TEXT_CHUNK_CHARS);
  }
  return chunks;
}

async function sendPayload(validated, token) {
  const textChunks = splitText(validated.text);
  const textResults = [];
  const imageResults = [];
  const fileResults = [];
  let texts = 0;
  let images = 0;
  let files = 0;
  let queued = 0;
  try {
    for (const chunk of textChunks) {
      const response = await sendWechatText(chunk);
      texts += 1;
      const queuedNow = Boolean(response && response.queued);
      if (queuedNow) queued += 1;
      const entry = { ret: response && response.ret !== undefined ? response.ret : null };
      if (queuedNow) entry.queued = true;
      textResults.push(entry);
    }
    for (const image of validated.images) {
      const result = await sendWechatImage(image.buffer, {
        filename: image.filename,
        mimeType: image.mimeType
      });
      images += 1;
      const queuedNow = Boolean(result && result.queued);
      if (queuedNow) queued += 1;
      const entry = {
        ret: result.response && result.response.ret !== undefined ? result.response.ret : null,
        bytes: image.buffer.length,
        filename: image.filename
      };
      if (queuedNow) entry.queued = true;
      imageResults.push(entry);
    }
    for (const file of validated.files) {
      const result = await sendWechatFile(file.buffer, {
        filename: file.filename,
        mimeType: file.mimeType
      });
      files += 1;
      const queuedNow = Boolean(result && result.queued);
      if (queuedNow) queued += 1;
      const entry = {
        ret: result.response && result.response.ret !== undefined ? result.response.ret : null,
        bytes: file.buffer.length,
        filename: file.filename
      };
      if (queuedNow) entry.queued = true;
      fileResults.push(entry);
    }
  } catch (error) {
    const message = errorMessage(error, token);
    console.error('[wechat-send] send failed:', message);
    return {
      status: 502,
      body: {
        ok: false,
        error: message,
        texts,
        images,
        files,
        queued
      }
    };
  }
  if (queued > 0) {
    console.error(`[wechat-send] queued ${queued} item(s); delivery continues when the WeChat window reopens`);
  }
  return {
    status: 200,
    body: {
      ok: true,
      texts,
      images,
      files,
      queued,
      results: { texts: textResults, images: imageResults, files: fileResults }
    }
  };
}

const HOST = process.env.DSH_WECHAT_SEND_HOST || DEFAULT_HOST;
const PORT = Number(process.env.DSH_WECHAT_SEND_PORT || DEFAULT_PORT);
if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error('[wechat-send] invalid DSH_WECHAT_SEND_PORT');
  process.exit(1);
}
const TOKEN = resolveToken();

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost');
    if (req.method === 'GET' && url.pathname === '/health') {
      sendJson(req, res, 200, { ok: true, linked: isWechatLinked(), queued: getWechatOutboundStatus().pending });
      return;
    }
    if (req.method === 'POST' && url.pathname === '/send') {
      if (!tokenMatches(req.headers.authorization, TOKEN)) {
        sendJson(req, res, 401, { ok: false, error: 'unauthorized' });
        return;
      }
      let payload;
      try {
        payload = await readJsonBody(req);
      } catch (error) {
        sendJson(req, res, error instanceof RequestError ? error.status : 400, { ok: false, error: errorMessage(error, TOKEN) });
        return;
      }
      let validated;
      try {
        validated = validatePayload(payload);
      } catch (error) {
        sendJson(req, res, error instanceof RequestError ? error.status : 400, { ok: false, error: errorMessage(error, TOKEN) });
        return;
      }
      const result = await sendPayload(validated, TOKEN);
      sendJson(req, res, result.status, result.body);
      return;
    }
    if (url.pathname === '/health' || url.pathname === '/send') {
      sendJson(req, res, 405, { ok: false, error: 'method not allowed' });
      return;
    }
    sendJson(req, res, 404, { ok: false, error: 'not found' });
  } catch (error) {
    console.error('[wechat-send] request failed:', errorMessage(error, TOKEN));
    if (!res.headersSent) sendJson(req, res, 500, { ok: false, error: 'internal error' });
    else if (!res.writableEnded) res.end();
  }
});

server.on('error', (error) => {
  console.error('[wechat-send] server error:', errorMessage(error, TOKEN));
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  console.error(`[wechat-send] listening on http://${HOST}:${PORT}`);
});

function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 3000).unref();
}

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
