import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SENDER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEND_SERVER = path.join(SENDER_DIR, 'send-server.mjs');

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = http.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function writeJson(file, value) {
  const temp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temp, JSON.stringify(value), { mode: 0o600 });
  fs.renameSync(temp, file);
}

async function waitFor(check, timeoutMs = 5000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('timed out waiting for condition');
}

test('send-server queues ret=-2 notifications and delivers them after an inbound message', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-send-server-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const calls = [];
  const ilink = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {}
      calls.push({ url: req.url, body: parsed });
      const payload = calls.length === 1
        ? { ret: -2, errmsg: 'prepare failed' }
        : { ret: 0, errmsg: '' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  const ilinkPort = await listen(ilink);
  t.after(() => new Promise((resolve) => ilink.close(resolve)));

  const owner = 'owner@im.wechat';
  writeJson(path.join(dir, 'account.json'), {
    botToken: 'test-bot-token',
    baseUrl: `http://127.0.0.1:${ilinkPort}`,
    ilinkUserId: owner
  });
  writeJson(path.join(dir, 'state.json'), {
    getUpdatesBuf: 'buf-0',
    contextTokens: { [owner]: 'ctx-0' },
    seen: ['m0'],
    lastUserId: owner
  });

  const port = await freePort();
  const token = 'test-send-token';
  const child = spawn(process.execPath, [SEND_SERVER], {
    cwd: SENDER_DIR,
    env: {
      ...process.env,
      HOME: dir,
      DSH_WECHAT_CLAWBOT_DIR: dir,
      DSH_WECHAT_SEND_TOKEN: token,
      DSH_WECHAT_SEND_HOST: '127.0.0.1',
      DSH_WECHAT_SEND_PORT: String(port),
      DSH_WECHAT_QUEUE_FILE: path.join(dir, 'send-queue-http.json'),
      DSH_WECHAT_QUEUE_POLL_MS: '50',
      DSH_WECHAT_QUEUE_PROBE_MS: '60000',
      DSH_WECHAT_QUEUE_RETRY_MS: '50'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000))
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    try {
      const response = await fetch(`${base}/health`);
      return response.ok;
    } catch {
      return false;
    }
  });

  const health = await (await fetch(`${base}/health`)).json();
  assert.equal(health.ok, true);
  assert.equal(health.linked, true);
  assert.equal(health.queued, 0);

  const unauthorized = await fetch(`${base}/send`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ text: 'x' })
  });
  assert.equal(unauthorized.status, 401);

  const response = await fetch(`${base}/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ text: '部署完成通知：abc123' })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.queued, 1);
  assert.equal(body.results.texts[0].queued, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/ilink/bot/sendmessage');
  assert.equal(calls[0].body.msg.item_list[0].text_item.text, '部署完成通知：abc123');

  const queuedHealth = await (await fetch(`${base}/health`)).json();
  assert.equal(queuedHealth.queued, 1);

  writeJson(path.join(dir, 'state.json'), {
    getUpdatesBuf: 'buf-1',
    contextTokens: { [owner]: 'ctx-1' },
    seen: ['m0', 'm1'],
    lastUserId: owner
  });

  await waitFor(() => calls.length >= 2, 4000);
  assert.equal(calls[1].url, '/ilink/bot/sendmessage');
  assert.equal(calls[1].body.msg.item_list[0].text_item.text, '部署完成通知：abc123');
  await waitFor(async () => {
    const status = await (await fetch(`${base}/health`)).json();
    return status.queued === 0;
  });
  assert.match(stderr, /queued 1 item/);
});

test('send-server uploads and sends file attachments as WeChat file items', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-send-server-file-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const uploads = [];
  const cdn = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      uploads.push({ url: req.url, body: Buffer.concat(chunks) });
      res.writeHead(200, { 'x-encrypted-param': 'download-param' });
      res.end('');
    });
  });
  const cdnPort = await listen(cdn);
  t.after(() => new Promise((resolve) => cdn.close(resolve)));

  const calls = [];
  const ilink = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
    });
    req.on('end', () => {
      let parsed = null;
      try {
        parsed = JSON.parse(body);
      } catch {}
      calls.push({ url: req.url, body: parsed });
      const payload = req.url === '/ilink/bot/getuploadurl'
        ? { ret: 0, upload_param: 'upload-param' }
        : { ret: 0, errmsg: '' };
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
  });
  const ilinkPort = await listen(ilink);
  t.after(() => new Promise((resolve) => ilink.close(resolve)));

  const owner = 'owner@im.wechat';
  writeJson(path.join(dir, 'account.json'), {
    botToken: 'test-bot-token',
    baseUrl: `http://127.0.0.1:${ilinkPort}`,
    cdnBaseUrl: `http://127.0.0.1:${cdnPort}`,
    ilinkUserId: owner
  });
  writeJson(path.join(dir, 'state.json'), {
    getUpdatesBuf: 'buf-0',
    contextTokens: { [owner]: 'ctx-0' },
    seen: ['m0'],
    lastUserId: owner
  });

  const port = await freePort();
  const token = 'test-send-token';
  const child = spawn(process.execPath, [SEND_SERVER], {
    cwd: SENDER_DIR,
    env: {
      ...process.env,
      HOME: dir,
      DSH_WECHAT_CLAWBOT_DIR: dir,
      DSH_WECHAT_SEND_TOKEN: token,
      DSH_WECHAT_SEND_HOST: '127.0.0.1',
      DSH_WECHAT_SEND_PORT: String(port),
      DSH_WECHAT_QUEUE_FILE: path.join(dir, 'send-queue-http.json'),
      DSH_WECHAT_QUEUE_POLL_MS: '50',
      DSH_WECHAT_QUEUE_PROBE_MS: '60000',
      DSH_WECHAT_QUEUE_RETRY_MS: '50'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString();
  });
  t.after(async () => {
    if (child.exitCode === null) {
      child.kill('SIGTERM');
      await Promise.race([
        new Promise((resolve) => child.once('exit', resolve)),
        new Promise((resolve) => setTimeout(resolve, 3000))
      ]);
      if (child.exitCode === null) child.kill('SIGKILL');
    }
  });

  const base = `http://127.0.0.1:${port}`;
  await waitFor(async () => {
    try {
      const response = await fetch(`${base}/health`);
      return response.ok;
    } catch {
      return false;
    }
  });

  const invalidFilename = await fetch(`${base}/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ files: [{ data: Buffer.from('zip').toString('base64') }] })
  });
  assert.equal(invalidFilename.status, 400);

  const zipBytes = Buffer.from('PK\u0003\u0004demo-archive-zip');
  const response = await fetch(`${base}/send`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`
    },
    body: JSON.stringify({
      files: [{
        filename: '../demo-archive.zip',
        mimeType: 'application/zip',
        data: zipBytes.toString('base64')
      }]
    })
  });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(body.files, 1);
  assert.equal(body.results.files[0].bytes, zipBytes.length);
  assert.equal(body.results.files[0].filename, 'demo-archive.zip');
  assert.equal(body.results.files[0].ret, 0);

  assert.equal(calls.length, 2);
  assert.equal(calls[0].url, '/ilink/bot/getuploadurl');
  assert.equal(calls[0].body.media_type, 3);
  assert.equal(calls[0].body.rawsize, zipBytes.length);
  assert.equal(calls[0].body.no_need_thumb, true);
  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].url.startsWith('/upload?encrypted_query_param=upload-param&filekey='), true);
  assert.notEqual(uploads[0].body.toString('utf8'), zipBytes.toString('utf8'));
  assert.equal(calls[1].url, '/ilink/bot/sendmessage');
  const item = calls[1].body.msg.item_list[0];
  assert.equal(item.type, 4);
  assert.equal(item.file_item.file_name, 'demo-archive.zip');
  assert.equal(item.file_item.len, String(zipBytes.length));
  assert.equal(item.file_item.media.encrypt_query_param, 'download-param');
  assert.equal(item.file_item.media.encrypt_type, 1);
  assert.equal(calls[1].body.msg.context_token, 'ctx-0');
  assert.doesNotMatch(stderr, /send failed/);
});
