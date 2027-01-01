import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import crypto from 'node:crypto';
import { z } from 'zod';
import QRCode from 'qrcode';
import { createOutboundSender } from './evidence.mjs';
import { createOutboundQueue } from './outbound-queue.mjs';

const SOURCE = 'wechat';
const OWNER = 'wechat-owner';

const FIXED_API = 'https://ilinkai.weixin.qq.com';
const ILINK_APP_ID = 'bot';
const CHANNEL_VERSION = '3.0.0';
const CLIENT_VERSION = ((3 & 0xff) << 16) | ((0 & 0xff) << 8) | (0 & 0xff);
const BOT_AGENT = 'DSH/1.0';

const HOME = process.env.HOME || os.homedir();
const DATA_DIR = process.env.DSH_WECHAT_CLAWBOT_DIR || path.join(HOME, '.dsh', 'wechat-clawbot');
const ACCOUNT_FILE = path.join(DATA_DIR, 'account.json');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const QR_CONTENT_FILE = path.join(DATA_DIR, 'qr-content.txt');
const QR_PNG_FILE = path.join(DATA_DIR, 'qr.png');
const QR_ASCII_FILE = path.join(DATA_DIR, 'qr-ascii.txt');
const PIN_FILE = path.join(DATA_DIR, 'pin.txt');
const RENEW_FILE = path.join(DATA_DIR, 'renew');
const DESKTOP_QR_FILE = path.join(HOME, 'Desktop', 'wechat-clawbot-qr.png');
const QR_HOST = process.env.DSH_WECHAT_QR_HOST || '0.0.0.0';
const QR_PORT = Number(process.env.DSH_WECHAT_QR_PORT || 19395);
const INBOUND_IMAGE_DIR = path.join(DATA_DIR, 'inbound-images');
const IMAGE_MEDIA_TYPES = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif' };
const INBOUND_IMAGE_KEY = /^wx_[A-Za-z0-9_-]+_\d+_(png|jpg|jpeg|webp|gif)$/;
const INBOUND_IMAGE_PATTERN = /\bwx_[A-Za-z0-9_-]+_\d+_(?:png|jpg|jpeg|webp|gif)\b/g;
const MAX_INBOUND_IMAGE_BYTES = 20 * 1024 * 1024;
const INBOUND_IMAGE_HOLD_MS = (() => {
  const value = Number(process.env.DSH_WECHAT_MEDIA_HOLD_MS);
  return Number.isFinite(value) && value >= 0 ? value : 30000;
})();

const qrState = {
  phase: 'idle',
  status: '',
  detail: '',
  updatedAt: new Date().toISOString(),
  hasQr: false
};

const ConfigSchema = z.object({
  pollSeconds: z.number().int().min(2).max(300).default(5)
}).strict();

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function saveJson(file, value, mode = 0o600) {
  ensureDir(path.dirname(file));
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, JSON.stringify(value, null, 2), { mode });
  fs.renameSync(temp, file);
  try { fs.chmodSync(file, mode); } catch {}
}

function loadAccount() {
  const account = loadJson(ACCOUNT_FILE, null);
  return account && typeof account.botToken === 'string' && account.botToken ? account : null;
}

function saveAccount(account) {
  saveJson(ACCOUNT_FILE, account, 0o600);
}

function clearAccount() {
  try { fs.rmSync(ACCOUNT_FILE, { force: true }); } catch {}
}

function loadState() {
  const raw = loadJson(STATE_FILE, {});
  return {
    getUpdatesBuf: typeof raw.getUpdatesBuf === 'string' ? raw.getUpdatesBuf : '',
    contextTokens: raw.contextTokens && typeof raw.contextTokens === 'object' ? raw.contextTokens : {},
    seen: Array.isArray(raw.seen) ? raw.seen.map(String).slice(-500) : [],
    lastUserId: typeof raw.lastUserId === 'string' ? raw.lastUserId : ''
  };
}

function saveState(state) {
  saveJson(STATE_FILE, state, 0o600);
}

function setQrState(patch) {
  Object.assign(qrState, patch, { updatedAt: new Date().toISOString() });
}

function pause(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

function apiHeaders({ token, post }) {
  const headers = {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(CLIENT_VERSION)
  };
  if (post) {
    headers['Content-Type'] = 'application/json';
    headers.AuthorizationType = 'ilink_bot_token';
    headers['X-WECHAT-UIN'] = Buffer.from(String(crypto.randomBytes(4).readUInt32BE(0))).toString('base64');
    if (token) headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function parseWeixinJson(rawText) {
  if (!rawText || !rawText.trim()) {
    throw new Error('Weixin API returned an empty response body');
  }
  const ids = new Set(['message_id', 'msg_id', 'svr_id']);
  let output = '';
  let index = 0;
  while (index < rawText.length) {
    if (rawText[index] !== '"') {
      output += rawText[index++];
      continue;
    }
    const start = index;
    index += 1;
    let escaped = false;
    while (index < rawText.length) {
      const ch = rawText[index++];
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') break;
    }
    const token = rawText.slice(start, index);
    output += token;
    let cursor = index;
    while (cursor < rawText.length && /\s/.test(rawText[cursor])) cursor += 1;
    if (rawText[cursor] !== ':') continue;
    let key;
    try { key = JSON.parse(token); } catch { continue; }
    if (typeof key !== 'string' || !ids.has(key)) continue;
    output += rawText.slice(index, cursor + 1);
    cursor += 1;
    while (cursor < rawText.length && /\s/.test(rawText[cursor])) output += rawText[cursor++];
    const numStart = cursor;
    if (rawText[cursor] === '-') cursor += 1;
    const digitStart = cursor;
    while (cursor < rawText.length && /\d/.test(rawText[cursor])) cursor += 1;
    if (cursor > digitStart) {
      output += `"${rawText.slice(numStart, cursor)}"`;
      index = cursor;
    } else {
      index = numStart;
    }
  }
  return JSON.parse(output);
}

async function apiRequest(baseUrl, endpoint, options = {}) {
  const {
    method = 'GET',
    body,
    token,
    timeoutMs = 20000,
    signal
  } = options;
  const url = `${String(baseUrl || FIXED_API).replace(/\/+$/, '')}/${String(endpoint).replace(/^\/+/, '')}`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  try {
    const response = await fetch(url, {
      method,
      headers: apiHeaders({ token, post: method === 'POST' }),
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: combined
    });
    const text = await response.text();
    if (!response.ok) {
      throw new Error(`Weixin API HTTP ${response.status}: ${text.slice(0, 300)}`);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

function baseInfo() {
  return { channel_version: CHANNEL_VERSION, bot_agent: BOT_AGENT };
}

async function writeQrFiles(imageContent) {
  ensureDir(DATA_DIR);
  ensureDir(path.dirname(DESKTOP_QR_FILE));
  fs.writeFileSync(QR_CONTENT_FILE, String(imageContent), { mode: 0o600 });
  await QRCode.toFile(QR_PNG_FILE, String(imageContent), {
    type: 'png',
    width: 720,
    margin: 2,
    errorCorrectionLevel: 'M'
  });
  try {
    fs.copyFileSync(QR_PNG_FILE, DESKTOP_QR_FILE);
    fs.chmodSync(DESKTOP_QR_FILE, 0o600);
  } catch {}
  const ascii = await QRCode.toString(String(imageContent), { type: 'terminal', small: true });
  fs.writeFileSync(QR_ASCII_FILE, ascii);
  setQrState({ hasQr: true, updatedAt: new Date().toISOString() });
}

function removeQrFiles() {
  for (const file of [QR_CONTENT_FILE, QR_PNG_FILE, QR_ASCII_FILE, DESKTOP_QR_FILE]) {
    try { fs.rmSync(file, { force: true }); } catch {}
  }
  setQrState({ hasQr: false });
}

let qrServer = null;

function ensureQrServer() {
  if (qrServer) return;
  qrServer = http.createServer((req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
      if (req.method === 'POST' && url.pathname === '/pin') {
        let body = '';
        req.on('data', (chunk) => {
          body += chunk;
          if (body.length > 4096) req.destroy();
        });
        req.on('end', () => {
          const params = new URLSearchParams(body);
          const code = (params.get('code') || '').trim();
          if (!code || !/^\d{1,12}$/.test(code)) {
            res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('Invalid PIN');
            return;
          }
          ensureDir(DATA_DIR);
          fs.writeFileSync(PIN_FILE, code, { mode: 0o600 });
          res.writeHead(303, { location: '/qr' });
          res.end();
        });
        return;
      }
      if ((req.method === 'GET' || req.method === 'POST') && url.pathname === '/renew') {
        ensureDir(DATA_DIR);
        try { fs.writeFileSync(RENEW_FILE, String(Date.now()), { mode: 0o600 }); } catch {}
        res.writeHead(303, { location: '/qr' });
        res.end();
        return;
      }
      if (req.method === 'GET' && url.pathname === '/qr.png') {
        if (!qrState.hasQr || !fs.existsSync(QR_PNG_FILE)) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
          res.end('No QR code right now');
          return;
        }
        res.writeHead(200, { 'content-type': 'image/png', 'cache-control': 'no-store' });
        fs.createReadStream(QR_PNG_FILE).pipe(res);
        return;
      }
      if (req.method === 'GET' && url.pathname === '/status') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: true, ...qrState, qrFile: QR_PNG_FILE, desktopQrFile: DESKTOP_QR_FILE }));
        return;
      }
      if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/qr')) {
        const needsPin = qrState.status.includes('need_verifycode');
        const msg = qrState.detail || 'Starting WeChat ClawBot login...';
        const body = qrState.hasQr
          ? `<img src="/qr.png?t=${Date.now()}" alt="WeChat ClawBot QR code" width="320" height="320">
             <p>${escapeHtml(msg)}</p>
             ${needsPin ? '<form method="post" action="/pin"><input name="code" inputmode="numeric" placeholder="Enter the number shown in WeChat"><button type="submit">Submit</button></form>' : ''}
             <form method="post" action="/renew"><button type="submit">Renew QR code</button></form>
             <script>setTimeout(() => location.reload(), 2500)</script>`
          : `<p>${escapeHtml(msg)}</p><script>setTimeout(() => location.reload(), 2500)</script>`;
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(`<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
          <title>WeChat ClawBot</title>
          <style>body{font-family:system-ui,sans-serif;display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:90vh;margin:0;padding:16px;text-align:center;background:#fff;color:#111}img{max-width:90vw;height:auto;image-rendering:pixelated;border:1px solid #ddd}p{max-width:560px;line-height:1.5}input,button{font-size:18px;padding:8px 12px;margin:6px}</style>
          <h2>WeChat ClawBot</h2>${body}`);
        return;
      }
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(String(error instanceof Error ? error.message : error));
    }
  });
  qrServer.on('error', (error) => {
    console.error('[wechat] QR server error:', error?.message || error);
  });
  qrServer.listen(QR_PORT, QR_HOST, () => {
    console.error(`[wechat] QR/status server listening on http://${QR_HOST}:${QR_PORT}/qr`);
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[ch]));
}

async function waitForPin(signal) {
  while (!signal?.aborted) {
    if (fs.existsSync(PIN_FILE)) {
      const code = fs.readFileSync(PIN_FILE, 'utf8').trim();
      try { fs.rmSync(PIN_FILE, { force: true }); } catch {}
      if (/^\d{1,12}$/.test(code)) return code;
    }
    await pause(500, signal);
  }
  return '';
}

async function fetchQrCode(localTokens, signal) {
  const raw = await apiRequest(FIXED_API, 'ilink/bot/get_bot_qrcode?bot_type=3', {
    method: 'POST',
    body: { local_token_list: localTokens },
    timeoutMs: 20000,
    signal
  });
  const data = JSON.parse(raw);
  if (!data.qrcode || !data.qrcode_img_content) {
    throw new Error('Weixin API did not return a QR code');
  }
  return data;
}

async function loginWithQr(source, signal) {
  ensureQrServer();
  const oldAccount = loadAccount();
  const localTokens = oldAccount?.botToken ? [oldAccount.botToken] : [];

  while (!signal.aborted) {
    const qr = await fetchQrCode(localTokens, signal);
    await writeQrFiles(qr.qrcode_img_content);
    setQrState({
      phase: 'waiting',
      status: 'wait',
      hasQr: true,
      detail: `Scan this QR code in WeChat to link ClawBot. Open http://<this-host>:${QR_PORT}/qr or the PNG file at ${DESKTOP_QR_FILE}`
    });
    console.error(`[wechat] QR code ready at ${QR_PNG_FILE} and http://0.0.0.0:${QR_PORT}/qr`);
    source.report('wechat', {
      state: 'paused',
      detail: `Scan the WeChat ClawBot QR code at http://<host>:${QR_PORT}/qr (PNG: ${DESKTOP_QR_FILE})`
    });

    let pollBase = FIXED_API;
    let pendingPin = '';
    let lastStatus = '';

    while (!signal.aborted) {
      if (fs.existsSync(RENEW_FILE)) {
        try { fs.rmSync(RENEW_FILE, { force: true }); } catch {}
        pendingPin = '';
        setQrState({
          phase: 'waiting',
          status: 'renew',
          detail: 'QR code refresh requested; requesting a new one...'
        });
        break;
      }
      if (!pendingPin && fs.existsSync(PIN_FILE)) {
        const code = fs.readFileSync(PIN_FILE, 'utf8').trim();
        try { fs.rmSync(PIN_FILE, { force: true }); } catch {}
        if (/^\d{1,12}$/.test(code)) pendingPin = code;
      }

      let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qr.qrcode)}`;
      if (pendingPin) endpoint += `&verify_code=${encodeURIComponent(pendingPin)}`;
      let statusResponse;
      try {
        const raw = await apiRequest(pollBase, endpoint, { timeoutMs: 40000, signal });
        statusResponse = JSON.parse(raw);
      } catch (error) {
        if (signal.aborted) return null;
        if (error?.name === 'AbortError') continue;
        console.error('[wechat] QR status request failed:', error?.message || error);
        await pause(1000, signal);
        continue;
      }

      const status = String(statusResponse.status || 'wait');
      if (status !== lastStatus) {
        console.error('[wechat] QR status:', status);
        lastStatus = status;
        setQrState({ status });
      }

      if (status.includes('need_verifycode')) {
        setQrState({
          phase: 'pin',
          status,
          detail: `WeChat is asking for the pairing number shown on your phone. Enter it at http://<this-host>:${QR_PORT}/qr (or write it to ${PIN_FILE}).`
        });
        source.report('wechat', {
          state: 'paused',
          detail: `WeChat pairing number required. Enter it at http://<host>:${QR_PORT}/qr`
        });
        pendingPin = '';
        const code = await waitForPin(signal);
        if (signal.aborted) return null;
        pendingPin = code;
        continue;
      }

      if (status === 'scaned' || status === 'scaned_but_redirect') {
        if (statusResponse.redirect_host) pollBase = `https://${statusResponse.redirect_host}`;
        if (status === 'scaned') {
          pendingPin = '';
          setQrState({
            phase: 'scanned',
            status: 'scaned',
            detail: 'QR code scanned. Confirm the login on your phone to finish linking.'
          });
          source.report('wechat', { state: 'paused', detail: 'QR scanned. Confirm on your phone to finish linking.' });
        }
        continue;
      }

      if (status === 'confirmed') {
        if (!statusResponse.bot_token || !statusResponse.ilink_bot_id) {
          throw new Error('Weixin login was confirmed but did not return bot credentials');
        }
        const account = {
          botToken: statusResponse.bot_token,
          ilinkBotId: statusResponse.ilink_bot_id,
          baseUrl: statusResponse.baseurl || FIXED_API,
          ilinkUserId: statusResponse.ilink_user_id || '',
          createdAt: new Date().toISOString()
        };
        saveAccount(account);
        removeQrFiles();
        setQrState({
          phase: 'connected',
          status: 'confirmed',
          hasQr: false,
          detail: 'WeChat ClawBot is linked.'
        });
        console.error('[wechat] login confirmed');
        return account;
      }

      if (status === 'expired' || status === 'verify_code_blocked') {
        pendingPin = '';
        setQrState({
          phase: 'waiting',
          status,
          detail: 'QR code expired; requesting a new one...'
        });
        break;
      }

      if (status === 'binded_redirect') {
        throw new Error('This WeChat account is already bound to another ClawBot client');
      }
    }
  }
  return null;
}

function extractMessageText(message) {
  for (const item of message.item_list || []) {
    if (item?.type === 1 && item.text_item?.text != null) return String(item.text_item.text);
    if (item?.type === 3 && item.voice_item?.text) return String(item.voice_item.text);
  }
  return '';
}

function messageTime(message) {
  const atMs = Number(message.create_time_ms);
  return Number.isFinite(atMs) && atMs > 0 ? new Date(atMs).toISOString() : new Date().toISOString();
}

function extractImageItems(message) {
  return (Array.isArray(message.item_list) ? message.item_list : []).filter((item) => item?.type === 2);
}

function parseAesKey(media) {
  const raw = media?.aes_key;
  if (!raw) return null;
  const decoded = Buffer.from(String(raw), 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32) {
    const hex = decoded.toString('ascii');
    if (/^[0-9a-fA-F]{32}$/.test(hex)) return Buffer.from(hex, 'hex');
  }
  return null;
}

function decryptAesEcb(ciphertext, key) {
  const decipher = crypto.createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function detectImageExtension(buffer) {
  if (!buffer || buffer.length < 12) return 'jpg';
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) return 'png';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'jpg';
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) return 'gif';
  if (buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 && buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50) return 'webp';
  return 'jpg';
}

async function downloadWechatImage(media, cdnBaseUrl, signal) {
  if (!media || typeof media.encrypt_query_param !== 'string' || !media.encrypt_query_param) {
    throw new Error('WeChat image has no download reference');
  }
  const key = parseAesKey(media);
  if (!key) throw new Error('WeChat image has no usable AES key');
  const base = String(cdnBaseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('WeChat CDN base URL is missing');
  const url = `${base}/download?encrypted_query_param=${encodeURIComponent(media.encrypt_query_param)}`;
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    try {
      const response = await fetch(url, { signal: combined });
      if (!response.ok) {
        const error = new Error(`WeChat image CDN download failed: HTTP ${response.status}`);
        if (response.status >= 400 && response.status < 500) error.noRetry = true;
        throw error;
      }
      const ciphertext = Buffer.from(await response.arrayBuffer());
      if (ciphertext.length > MAX_INBOUND_IMAGE_BYTES + 16) throw new Error('The image exceeds the inbound download byte limit');
      return decryptAesEcb(ciphertext, key);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error?.noRetry) throw error;
      lastError = error?.name === 'AbortError' ? new Error('WeChat image CDN download timed out') : error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('WeChat image CDN download failed');
}

function sanitizeMessageId(id) {
  return String(id).replace(/[^A-Za-z0-9_-]/g, '_');
}

function saveInboundImage(buffer, messageId, index) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) throw new Error('Downloaded WeChat image is empty');
  if (buffer.length > MAX_INBOUND_IMAGE_BYTES) throw new Error('The image exceeds the inbound download byte limit');
  const ext = detectImageExtension(buffer);
  const key = `wx_${sanitizeMessageId(messageId)}_${index}_${ext}`;
  ensureDir(INBOUND_IMAGE_DIR);
  const target = path.join(INBOUND_IMAGE_DIR, key);
  const temp = `${target}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, buffer, { mode: 0o600 });
  fs.renameSync(temp, target);
  try { fs.chmodSync(target, 0o600); } catch {}
  return { key, path: target, ext, bytes: buffer.length };
}

function wechatImageKeys(text) {
  const value = typeof text === 'string' ? text : '';
  return [...new Set(value.match(INBOUND_IMAGE_PATTERN) ?? [])];
}

function buildInboundText(entry) {
  const parts = [];
  if (typeof entry.text === 'string' && entry.text.trim()) parts.push(entry.text);
  for (const image of entry.images || []) parts.push(`[Image: ${image.key}] 文件已保存到: ${image.path}`);
  for (const failure of entry.failures || []) parts.push(`[收到图片 - 下载失败]${failure ? ` (${failure})` : ''}`);
  return parts.join('\n').trim();
}

function triggerFromInboundEntry(entry, account) {
  const id = String(entry.messageId);
  const text = buildInboundText(entry);
  return {
    id: 'wechat-message-' + id,
    source: SOURCE,
    threads: [{ source: SOURCE, id }],
    actor: { source: SOURCE, id: OWNER },
    human: true,
    addressed: 'direct',
    at: entry.at || new Date().toISOString(),
    text,
    channel: {
      source: SOURCE,
      thread: 'wechat:' + id,
      address: { owner: OWNER, messageId: id }
    },
    meta: {
      messageId: id,
      sender: OWNER,
      wechatSenderId: entry.wechatSenderId || account?.ilinkUserId || '',
      receivedAt: new Date().toISOString()
    }
  };
}

function triggerFromMessage(message, account, extras = {}) {
  const id = String(message.message_id || message.client_id || message.seq || Date.now());
  return triggerFromInboundEntry({
    messageId: id,
    at: messageTime(message),
    wechatSenderId: message.from_user_id || '',
    text: extractMessageText(message),
    images: extras.images || [],
    failures: extras.failures || []
  }, account);
}

async function readWechatAdmissionImage(agent, commands, trigger, message, key, stateDir, signal) {
  const text = typeof message?.text === 'string' ? message.text : String(trigger?.text ?? '');
  if (!wechatImageKeys(text).includes(key)) throw new Error('Choose an image key from this source message');
  const match = INBOUND_IMAGE_KEY.exec(key);
  if (!match) throw new Error('Invalid WeChat image key');
  const attachments = agent.ctx.get('attachments');
  if (!attachments) throw new Error('Image reading is unavailable: no attachment service is mounted');
  const route = agent.session?.requestHeader?.()?.config;
  const provider = route?.provider ?? agent.options?.provider;
  const model = route?.model ?? agent.options?.model;
  const llm = agent.ctx.get('llm');
  if (!llm || !provider || !model) throw new Error('Image reading is unavailable: the current model route is unresolved');
  if (!(await llm.resolveModelInfo(provider, model, signal)).inputModalities?.includes('image')) throw new Error(`Model ${model} does not support image input; the image has not been inspected`);
  signal?.throwIfAborted?.();
  const filePath = path.join(INBOUND_IMAGE_DIR, key);
  const file = await fs.promises.stat(filePath);
  if (!file.isFile() || file.size > Math.min(attachments.imageLimits.maxImageBytes, attachments.imageLimits.maxMessageImageBytes)) throw new Error('The image exceeds the deployment byte limit or is not a regular file');
  const data = await fs.promises.readFile(filePath, { signal });
  signal?.throwIfAborted?.();
  const mediaType = IMAGE_MEDIA_TYPES[match[1]];
  const image = await attachments.saveImage({ data, mediaType, name: key });
  signal?.throwIfAborted?.();
  return { source_message_id: String(message?.id ?? ''), image_key: key, image };
}

const wechatThreadContext = {
  messageId: (trigger) => String(trigger?.meta?.messageId ?? ''),
  read: async (_commands, trigger, part) => {
    const id = String(trigger?.meta?.messageId ?? '');
    if (part === 'parent') return { messages: [], body: { status: 'no_parent' }, status: 'no_parent' };
    const message = { id, from: OWNER, at: trigger.at, text: String(trigger?.text ?? '') };
    return {
      messages: [message],
      body: part === 'thread' ? { status: 'available', messages: [message] } : { status: 'available', message }
    };
  },
  images: wechatImageKeys,
  image: (agent, commands, trigger, message, key, stateDir, signal) => readWechatAdmissionImage(agent, commands, trigger, message, key, stateDir, signal)
};

async function getUpdates(account, state, signal) {
  try {
    const raw = await apiRequest(account.baseUrl, 'ilink/bot/getupdates', {
      method: 'POST',
      body: { get_updates_buf: state.getUpdatesBuf || '', base_info: baseInfo() },
      token: account.botToken,
      timeoutMs: 45000,
      signal
    });
    return parseWeixinJson(raw);
  } catch (error) {
    if (signal?.aborted) throw error;
    if (error?.name === 'AbortError') {
      return { ret: 0, msgs: [], get_updates_buf: state.getUpdatesBuf || '' };
    }
    throw error;
  }
}

async function notifyLifecycle(account, endpoint, signal) {
  try {
    await apiRequest(account.baseUrl, endpoint, {
      method: 'POST',
      body: { base_info: baseInfo() },
      token: account.botToken,
      timeoutMs: 10000,
      signal
    });
  } catch (error) {
    if (!signal?.aborted) console.error(`[wechat] ${endpoint} failed:`, error?.message || error);
  }
}

function wechatApiSendError(prefix, response) {
  const error = new Error(`${prefix}: ret=${response.ret} ${response.errmsg || ''}`.trim());
  error.ret = response.ret;
  error.errcode = response.errcode;
  error.errmsg = response.errmsg;
  return error;
}

async function sendWechatTextNow(text) {
  const account = loadAccount();
  if (!account) throw new Error('WeChat ClawBot is not linked yet; scan the QR code first');
  const state = loadState();
  const owner = account.ilinkUserId || state.lastUserId || Object.keys(state.contextTokens)[0];
  if (!owner) throw new Error('No WeChat conversation yet; send a message to ClawBot from WeChat first');
  const contextToken = state.contextTokens[owner] || '';
  const body = {
    msg: {
      from_user_id: '',
      to_user_id: owner,
      client_id: `dsh-wechat-${crypto.randomUUID()}`,
      message_type: 2,
      message_state: 2,
      context_token: contextToken || undefined,
      item_list: [{ type: 1, text_item: { text } }]
    },
    base_info: baseInfo()
  };
  const raw = await apiRequest(account.baseUrl, 'ilink/bot/sendmessage', {
    method: 'POST',
    body,
    token: account.botToken,
    timeoutMs: 30000
  });
  const response = parseWeixinJson(raw);
  if (response.ret && response.ret !== 0) {
    throw wechatApiSendError('WeChat send failed', response);
  }
  return response;
}

function resolveWechatRecipient() {
  const account = loadAccount();
  if (!account) throw new Error('WeChat ClawBot is not linked yet; scan the QR code first');
  const state = loadState();
  const owner = account.ilinkUserId || state.lastUserId || Object.keys(state.contextTokens)[0];
  if (!owner) throw new Error('No WeChat conversation yet; send a message to ClawBot from WeChat first');
  return { account, owner, contextToken: state.contextTokens[owner] || '' };
}

function isWechatLinked() {
  return Boolean(loadAccount());
}

function aesEcbPaddedSize(size) {
  return Math.ceil((size + 1) / 16) * 16;
}

function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function resolveCdnBaseUrl(account) {
  const configured = process.env.DSH_WECHAT_CDN_BASE_URL || account.cdnBaseUrl || 'https://novac2c.cdn.weixin.qq.com/c2c';
  return String(configured).replace(/\/+$/, '');
}

function buildCdnUploadUrl(cdnBaseUrl, uploadParam, filekey) {
  return `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`;
}

async function uploadWechatCdn({ ciphertext, uploadFullUrl, uploadParam, filekey, cdnBaseUrl }) {
  const full = typeof uploadFullUrl === 'string' ? uploadFullUrl.trim() : '';
  const url = full || (uploadParam ? buildCdnUploadUrl(cdnBaseUrl, uploadParam, filekey) : '');
  if (!url) throw new Error('Weixin getuploadurl returned no upload URL');
  let lastError = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60000);
    try {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: ciphertext,
        signal: controller.signal
      });
      if (response.status >= 400 && response.status < 500) {
        const detail = response.headers.get('x-error-message') || (await response.text().catch(() => ''));
        const error = new Error(`CDN upload client error ${response.status}: ${String(detail).slice(0, 200)}`);
        error.noRetry = true;
        throw error;
      }
      if (response.status !== 200) {
        const detail = response.headers.get('x-error-message') || `status ${response.status}`;
        throw new Error(`CDN upload server error: ${String(detail).slice(0, 200)}`);
      }
      const downloadParam = response.headers.get('x-encrypted-param');
      if (!downloadParam) throw new Error('CDN upload response missing x-encrypted-param header');
      return downloadParam;
    } catch (error) {
      if (error?.noRetry) throw error;
      lastError = error?.name === 'AbortError' ? new Error('CDN upload timed out') : error;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError instanceof Error ? lastError : new Error('CDN upload failed');
}

async function sendWechatImageNow(data, options = {}) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new Error('WeChat image data must be a non-empty Buffer');
  }
  const { account, owner, contextToken } = resolveWechatRecipient();
  const rawsize = data.length;
  const rawfilemd5 = crypto.createHash('md5').update(data).digest('hex');
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = crypto.randomBytes(16).toString('hex');
  const aeskey = crypto.randomBytes(16);
  const aeskeyHex = aeskey.toString('hex');
  const rawUpload = await apiRequest(account.baseUrl, 'ilink/bot/getuploadurl', {
    method: 'POST',
    body: {
      filekey,
      media_type: 1,
      to_user_id: owner,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskeyHex,
      base_info: baseInfo()
    },
    token: account.botToken,
    timeoutMs: 30000
  });
  const uploadInfo = parseWeixinJson(rawUpload);
  const uploadFullUrl = typeof uploadInfo.upload_full_url === 'string' ? uploadInfo.upload_full_url.trim() : '';
  const uploadParam = typeof uploadInfo.upload_param === 'string' ? uploadInfo.upload_param : '';
  if (!uploadFullUrl && !uploadParam) {
    const detail = uploadInfo.errmsg ? `: ${String(uploadInfo.errmsg).slice(0, 200)}` : '';
    throw new Error(`Weixin getuploadurl returned no upload URL${detail}`);
  }
  const ciphertext = encryptAesEcb(data, aeskey);
  if (ciphertext.length !== filesize) throw new Error('WeChat image encryption size mismatch');
  const downloadEncryptedQueryParam = await uploadWechatCdn({
    ciphertext,
    uploadFullUrl,
    uploadParam,
    filekey,
    cdnBaseUrl: resolveCdnBaseUrl(account)
  });
  const body = {
    msg: {
      from_user_id: '',
      to_user_id: owner,
      client_id: `dsh-wechat-${crypto.randomUUID()}`,
      message_type: 2,
      message_state: 2,
      context_token: contextToken || undefined,
      item_list: [{
        type: 2,
        image_item: {
          media: {
            encrypt_query_param: downloadEncryptedQueryParam,
            aes_key: Buffer.from(aeskeyHex).toString('base64'),
            encrypt_type: 1
          },
          mid_size: filesize
        }
      }]
    },
    base_info: baseInfo()
  };
  const raw = await apiRequest(account.baseUrl, 'ilink/bot/sendmessage', {
    method: 'POST',
    body,
    token: account.botToken,
    timeoutMs: 30000
  });
  const response = parseWeixinJson(raw);
  if (response.ret && response.ret !== 0) {
    throw wechatApiSendError('WeChat image send failed', response);
  }
  return {
    filekey,
    rawsize,
    filesize,
    midSize: filesize,
    filename: typeof options.filename === 'string' ? options.filename : '',
    mimeType: typeof options.mimeType === 'string' ? options.mimeType : '',
    response
  };
}

async function sendWechatFileNow(data, options = {}) {
  if (!Buffer.isBuffer(data) || data.length === 0) {
    throw new Error('WeChat file data must be a non-empty Buffer');
  }
  const filename = typeof options.filename === 'string' && options.filename.trim()
    ? options.filename.trim()
    : 'file';
  const { account, owner, contextToken } = resolveWechatRecipient();
  const rawsize = data.length;
  const rawfilemd5 = crypto.createHash('md5').update(data).digest('hex');
  const filesize = aesEcbPaddedSize(rawsize);
  const filekey = crypto.randomBytes(16).toString('hex');
  const aeskey = crypto.randomBytes(16);
  const aeskeyHex = aeskey.toString('hex');
  const rawUpload = await apiRequest(account.baseUrl, 'ilink/bot/getuploadurl', {
    method: 'POST',
    body: {
      filekey,
      media_type: 3,
      to_user_id: owner,
      rawsize,
      rawfilemd5,
      filesize,
      no_need_thumb: true,
      aeskey: aeskeyHex,
      base_info: baseInfo()
    },
    token: account.botToken,
    timeoutMs: 30000
  });
  const uploadInfo = parseWeixinJson(rawUpload);
  const uploadFullUrl = typeof uploadInfo.upload_full_url === 'string' ? uploadInfo.upload_full_url.trim() : '';
  const uploadParam = typeof uploadInfo.upload_param === 'string' ? uploadInfo.upload_param : '';
  if (!uploadFullUrl && !uploadParam) {
    const detail = uploadInfo.errmsg ? `: ${String(uploadInfo.errmsg).slice(0, 200)}` : '';
    throw new Error(`Weixin getuploadurl returned no upload URL${detail}`);
  }
  const ciphertext = encryptAesEcb(data, aeskey);
  if (ciphertext.length !== filesize) throw new Error('WeChat file encryption size mismatch');
  const downloadEncryptedQueryParam = await uploadWechatCdn({
    ciphertext,
    uploadFullUrl,
    uploadParam,
    filekey,
    cdnBaseUrl: resolveCdnBaseUrl(account)
  });
  const body = {
    msg: {
      from_user_id: '',
      to_user_id: owner,
      client_id: `dsh-wechat-${crypto.randomUUID()}`,
      message_type: 2,
      message_state: 2,
      context_token: contextToken || undefined,
      item_list: [{
        type: 4,
        file_item: {
          media: {
            encrypt_query_param: downloadEncryptedQueryParam,
            aes_key: Buffer.from(aeskeyHex).toString('base64'),
            encrypt_type: 1
          },
          file_name: filename,
          len: String(rawsize)
        }
      }]
    },
    base_info: baseInfo()
  };
  const raw = await apiRequest(account.baseUrl, 'ilink/bot/sendmessage', {
    method: 'POST',
    body,
    token: account.botToken,
    timeoutMs: 30000
  });
  const response = parseWeixinJson(raw);
  if (response.ret && response.ret !== 0) {
    throw wechatApiSendError('WeChat file send failed', response);
  }
  return {
    filekey,
    rawsize,
    filesize,
    filename,
    mimeType: typeof options.mimeType === 'string' ? options.mimeType : '',
    response
  };
}

const outboundQueue = createOutboundQueue({
  file: process.env.DSH_WECHAT_QUEUE_FILE || path.join(DATA_DIR, 'send-queue.json'),
  readInboundCursor: () => {
    const seen = loadState().seen;
    return seen.length ? seen[seen.length - 1] : '';
  },
  sendText: sendWechatTextNow,
  sendImage: sendWechatImageNow,
  sendFile: sendWechatFileNow,
  pollMs: Number(process.env.DSH_WECHAT_QUEUE_POLL_MS) || 5000,
  probeMs: Number(process.env.DSH_WECHAT_QUEUE_PROBE_MS) || 60000,
  retryMs: Number(process.env.DSH_WECHAT_QUEUE_RETRY_MS) || 5000,
  mergeLimit: Number(process.env.DSH_WECHAT_QUEUE_MERGE_LIMIT) || 3000,
  log: console
});

async function sendWechatText(text) {
  return outboundQueue.sendText(text);
}

async function sendWechatImage(data, options = {}) {
  return outboundQueue.sendImage(data, options);
}

async function sendWechatFile(data, options = {}) {
  return outboundQueue.sendFile(data, options);
}

function getWechatOutboundStatus() {
  return outboundQueue.status();
}

function createInboundHold({ deliver, holdMs = INBOUND_IMAGE_HOLD_MS, log = console } = {}) {
  let pending = null;
  let timer = null;
  const clearTimer = () => {
    if (timer) { clearTimeout(timer); timer = null; }
  };
  const deliverEntry = async (entry) => {
    try {
      await deliver(entry);
    } catch (error) {
      const output = log?.error || log || console.error;
      output('[wechat] failed to deliver inbound message:', error?.message || error);
    }
  };
  const arm = () => {
    clearTimer();
    timer = setTimeout(() => {
      timer = null;
      const entry = pending;
      pending = null;
      if (entry) void deliverEntry(entry);
    }, Math.max(0, holdMs));
    if (typeof timer.unref === 'function') timer.unref();
  };
  return {
    async accept(entry) {
      const normalized = {
        messageId: entry.messageId,
        at: entry.at,
        text: typeof entry.text === 'string' ? entry.text : '',
        images: Array.isArray(entry.images) ? entry.images : [],
        failures: Array.isArray(entry.failures) ? entry.failures : [],
        wechatSenderId: entry.wechatSenderId || ''
      };
      if (normalized.text.trim()) {
        clearTimer();
        const held = pending;
        pending = null;
        const merged = held ? {
          ...normalized,
          images: [...held.images, ...normalized.images],
          failures: [...held.failures, ...normalized.failures]
        } : normalized;
        await deliverEntry(merged);
        return;
      }
      const held = pending;
      pending = held ? {
        ...normalized,
        images: [...held.images, ...normalized.images],
        failures: [...held.failures, ...normalized.failures]
      } : normalized;
      arm();
    },
    async flush() {
      clearTimer();
      const entry = pending;
      pending = null;
      if (entry) await deliverEntry(entry);
    },
    pendingImages() {
      return pending ? pending.images.length : 0;
    }
  };
}

const SA_LIST_COMMAND = /^#SA\s+list$/i;
const SA_LIST_LIMIT = 20;
const SA_LIST_TITLE_CHARS = 60;
const SA_STAGE_LABELS = {
  working: '执行中',
  queued: '排队中',
  review: '待验收',
  answer: '待回答',
  blocked: '待处理受阻',
  failed: '待处理失败',
  delivery: '输入未送达',
  idle: '等待新触发'
};
const SA_STAGE_ORDER = { working: 0, queued: 1, review: 2, answer: 2, blocked: 2, failed: 2, delivery: 2, idle: 3 };

function isSaListEntry(entry) {
  const text = typeof entry?.text === 'string' ? entry.text.trim() : '';
  if (!SA_LIST_COMMAND.test(text)) return false;
  return (entry.images?.length ?? 0) === 0 && (entry.failures?.length ?? 0) === 0;
}

function saTicketStage(ticket) {
  if (ticket.ended) return 'ended';
  if (ticket.delivery) return 'delivery';
  if (ticket.attention) return 'answer';
  const assignments = Array.isArray(ticket.assignments) ? ticket.assignments : [];
  const assignment = assignments[assignments.length - 1];
  const report = assignment?.report;
  const state = report?.state;
  if (state === 'ready') return 'review';
  if ((state === 'blocked' || state === 'failed') && !(Array.isArray(ticket.inputs) && ticket.inputs.some(input => input?.kind === 'trigger' && input.human && !input.context && input.at > report.at))) return state;
  if (!assignment || assignment.state === 'pending') return 'queued';
  if (state === 'waiting' || assignment.state === 'ended') return 'idle';
  return 'working';
}

function saListTitle(value) {
  const title = String(value ?? '').replace(/\s+/g, ' ').trim() || '未命名工单';
  return title.length <= SA_LIST_TITLE_CHARS ? title : `${title.slice(0, SA_LIST_TITLE_CHARS - 1)}…`;
}

function saListText(tickets) {
  const open = (Array.isArray(tickets) ? tickets : []).filter(ticket => ticket && !ticket.ended);
  if (open.length === 0) return '当前没有进行中的工单。';
  const ranked = open.map((ticket, index) => ({ ticket, stage: saTicketStage(ticket), index }));
  ranked.sort((a, b) => (SA_STAGE_ORDER[a.stage] ?? 9) - (SA_STAGE_ORDER[b.stage] ?? 9) || a.index - b.index);
  const shown = ranked.slice(0, SA_LIST_LIMIT);
  const lines = [`当前进行中的工单（${open.length} 个）：`];
  shown.forEach(({ ticket, stage }, index) => {
    lines.push(`${index + 1}. [${SA_STAGE_LABELS[stage] ?? '进行中'}] ${saListTitle(ticket.title)}（${String(ticket.id ?? '').slice(0, 12)}）`);
  });
  if (ranked.length > shown.length) lines.push(`…还有 ${ranked.length - shown.length} 个工单，请在管理台查看完整列表。`);
  return lines.join('\n');
}

function replySaList(ctx, trigger, entry) {
  const tickets = typeof ctx.tickets?.open === 'function' ? ctx.tickets.open() : [];
  ctx.notify({
    id: `wechat-command-${String(entry?.messageId ?? trigger.id)}`,
    channel: trigger.channel,
    kind: 'notice',
    text: saListText(tickets)
  });
}

async function deliverInboundEntry(ctx, entry, account) {
  const trigger = triggerFromInboundEntry(entry, account);
  if (!trigger.text || !trigger.text.trim()) return;
  if (isSaListEntry(entry)) {
    replySaList(ctx, trigger, entry);
    return;
  }
  await ctx.receive(trigger);
}

async function processUpdates(ctx, source, account, response, signal, hold) {
  const state = loadState();
  if (response.get_updates_buf && typeof response.get_updates_buf === 'string') {
    state.getUpdatesBuf = response.get_updates_buf;
  }
  const seen = new Set(state.seen);

  for (const message of response.msgs || []) {
    if (signal.aborted) break;
    if (Number(message.message_type) !== 1) continue;
    const id = String(message.message_id || message.client_id || message.seq || '');
    if (!id || seen.has(id)) continue;
    if (account.ilinkUserId && message.from_user_id && message.from_user_id !== account.ilinkUserId) {
      console.error('[wechat] ignored message from a different WeChat user');
      continue;
    }
    const text = extractMessageText(message);
    const imageItems = extractImageItems(message);
    if ((!text || !text.trim()) && imageItems.length === 0) continue;
    if (message.from_user_id && message.context_token) {
      state.contextTokens[message.from_user_id] = message.context_token;
      state.lastUserId = message.from_user_id;
    }
    state.seen.push(id);
    if (state.seen.length > 500) state.seen.splice(0, state.seen.length - 500);
    seen.add(id);
    saveState(state);
    outboundQueue.noteInbound(id);

    const images = [];
    const failures = [];
    for (let index = 0; index < imageItems.length; index += 1) {
      const item = imageItems[index];
      try {
        const buffer = await downloadWechatImage(item.image_item?.media, resolveCdnBaseUrl(account), signal);
        images.push(saveInboundImage(buffer, id, index));
      } catch (error) {
        if (signal.aborted) {
          failures.push('aborted');
          break;
        }
        console.error(`[wechat] failed to download inbound image ${id}#${index}:`, error?.message || error);
        failures.push(String(error?.message || error).slice(0, 200));
      }
    }
    const entry = {
      messageId: id,
      at: messageTime(message),
      text: text || '',
      images,
      failures,
      wechatSenderId: message.from_user_id || ''
    };
    if (hold) await hold.accept(entry);
    else await deliverInboundEntry(ctx, entry, account);
  }

  saveState(state);
}

async function runBridge(ctx, source, signal) {
  ensureQrServer();
  let account = loadAccount();

  if (!account) {
    account = await loginWithQr(source, signal);
    if (!account) return;
  }

  setQrState({ phase: 'connected', status: 'confirmed', hasQr: false, detail: 'WeChat ClawBot is linked.' });
  removeQrFiles();
  await notifyLifecycle(account, 'ilink/bot/msg/notifystart', signal);
  const hold = createInboundHold({
    deliver: (entry) => deliverInboundEntry(ctx, entry, account),
    holdMs: INBOUND_IMAGE_HOLD_MS,
    log: console
  });

  try {
    while (!signal.aborted) {
      const state = loadState();
      let response;
      try {
        response = await getUpdates(account, state, signal);
      } catch (error) {
        if (signal.aborted) break;
        throw error;
      }

      const code = Number(response.errcode ?? response.ret ?? 0);
      if (code === -14) {
        const err = new Error('WeChat session expired; a new QR scan is required');
        err.code = 'WECHAT_STALE_TOKEN';
        throw err;
      }
      if (code !== 0) {
        throw new Error(`WeChat getUpdates failed: ret=${response.ret ?? 0} errcode=${response.errcode ?? 0} ${response.errmsg || ''}`.trim());
      }

      await processUpdates(ctx, source, account, response, signal, hold);
      source.report('wechat', { state: 'ready', detail: 'Watching WeChat ClawBot for messages and images' });
    }
  } finally {
    await hold.flush();
    if (!signal.aborted) await notifyLifecycle(account, 'ilink/bot/msg/notifystop', signal);
  }
}

export const wechatKind = {
  kind: SOURCE,
  title: { zh: '微信 ClawBot', en: 'WeChat ClawBot' },
  description: {
    zh: '通过本机自带的 WeChat ClawBot 桥接收主人以 #SA 开头的微信任务，并把工单的确认、问题与结果发回主人微信。支持扫码登录。',
    en: 'Built-in WeChat ClawBot bridge that links by QR login, receives owner tasks starting with #SA, and sends acknowledgements, questions and results back on WeChat.'
  },
  schema: ConfigSchema,
  fields: [{
    key: 'pollSeconds',
    type: 'number',
    advanced: true,
    min: 2,
    max: 300,
    label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' },
    hint: { zh: '兼容保留字段；ClawBot 通过长轮询接收消息。', en: 'Kept for compatibility; ClawBot receives messages via long polling.' }
  }],
  health: ['wechat'],
  scope: () => ({ listened: true, observed: false }),
  threadContext: wechatThreadContext,
  channel: {
    allowed: () => true,
    send: async (_host, message) => {
      const text = typeof message?.text === 'string' ? message.text : String(message?.text ?? '');
      if (text) await sendWechatText(text);
      return 'sent';
    },
    link: () => ({ url: '', label: { zh: '微信', en: 'WeChat' } })
  },
  find: (query) => {
    const match = /wechat-message-(\d+)/.exec(query) || /(?:wechat|微信)[:#\s]+(\d+)/i.exec(query);
    return { threads: match ? [match[1]] : [], terms: [] };
  },
  policy: {
    schema: z.object({
      allowed: z.array(z.object({ id: z.string().regex(/^[A-Za-z0-9-]+$/) }).strict()).default([])
    }).strict(),
    fields: [{
      key: 'allowed',
      type: 'rows',
      label: { zh: '能通过微信发起工作的人', en: 'WeChat senders that may originate work' },
      hint: { zh: '只接受名单里的发送者；当前 ClawBot 以 wechat-owner 代表已绑定微信的主人。', en: 'Only senders on this list are accepted; the QR-linked owner is represented as wechat-owner.' },
      columns: [{ key: 'id', type: 'text', label: { zh: '发送者', en: 'Sender' }, pattern: '[A-Za-z0-9\\-]+' }]
    }],
    explicit: { zh: '微信里以 #SA 开头的消息', en: 'WeChat messages starting with #SA' }
  }
};

const name = 'dsh-superagent-wechat';
const inject = ['orchestrator'];

async function watch(ctx, signal) {
  await ctx.ready;
  if (!ctx.configured()) {
    ctx.report('wechat', { state: 'paused', detail: 'Waiting for the deployment check' });
    return;
  }

  let failures = 0;
  while (!signal.aborted) {
    try {
      await runBridge(ctx, ctx, signal);
      failures = 0;
    } catch (error) {
      if (signal.aborted) break;
      if (error?.code === 'WECHAT_STALE_TOKEN') {
        clearAccount();
        setQrState({ phase: 'waiting', status: 'expired', hasQr: false, detail: 'WeChat session expired; requesting a new QR code...' });
        ctx.report('wechat', { state: 'paused', detail: 'WeChat session expired; scan the new QR code to reconnect.' });
        continue;
      }
      failures += 1;
      console.error('[wechat] bridge error:', error?.stack || error);
      if (failures >= 2) {
        ctx.report('wechat', { state: 'error', detail: String(error instanceof Error ? error.message : error).slice(0, 500) });
      }
      await pause(5000, signal);
    }
  }
}

function apply(ctx) {
  let source;
  const sender = createOutboundSender({
    source: () => source,
    sendText: sendWechatText,
    sendImage: sendWechatImage,
    log: console
  });
  const kind = {
    ...wechatKind,
    channel: {
      ...wechatKind.channel,
      send: (host, message) => sender(host, message)
    }
  };
  ctx.effect(() => ctx.orchestrator.sources.register(kind), 'wechat: source kind');
  ctx.effect(() => {
    source = ctx.orchestrator.context(kind);
    const controller = new AbortController();
    const running = watch(source, controller.signal).catch((error) => {
      console.error('[wechat] watcher crashed:', error?.stack || error);
      source.report('wechat', { state: 'error', detail: String(error instanceof Error ? error.message : error) });
    });
    return async () => {
      controller.abort();
      await running;
    };
  });
}

export {
  apply,
  inject,
  name,
  sendWechatText,
  sendWechatImage,
  sendWechatFile,
  getWechatOutboundStatus,
  isWechatLinked,
  createInboundHold,
  decryptAesEcb,
  detectImageExtension,
  downloadWechatImage,
  extractImageItems,
  extractMessageText,
  isSaListEntry,
  parseAesKey,
  processUpdates,
  saListText,
  saTicketStage,
  saveInboundImage,
  triggerFromInboundEntry,
  triggerFromMessage,
  wechatImageKeys
};
