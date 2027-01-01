import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createOutboundQueue, isWechatWindowLimitError, isPermanentWechatSendError } from '../outbound-queue.mjs';

const silentLog = { log() {}, warn() {}, error() {} };

function limitError() {
  const error = new Error('WeChat send failed: ret=-2 prepare failed');
  error.ret = -2;
  error.errmsg = 'prepare failed';
  return error;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-queue-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function waitFor(check, timeoutMs = 1500) {
  return new Promise((resolve, reject) => {
    const start = Date.now();
    const tick = async () => {
      try {
        if (await check()) return resolve();
        if (Date.now() - start > timeoutMs) return reject(new Error('timed out waiting for queue condition'));
        setTimeout(tick, 10);
      } catch (error) {
        reject(error);
      }
    };
    tick();
  });
}

test('isWechatWindowLimitError only matches the ret=-2 prepare failed response', () => {
  assert.equal(isWechatWindowLimitError(limitError()), true);
  assert.equal(isWechatWindowLimitError(new Error('WeChat image send failed: ret=-2 prepare failed')), true);
  assert.equal(isWechatWindowLimitError(new Error('Weixin API HTTP 500: ret=-2 prepare failed')), true);
  assert.equal(isWechatWindowLimitError(new Error('WeChat send failed: ret=-2 other failure')), false);
  assert.equal(isWechatWindowLimitError(new Error('WeChat send failed: ret=-14 session timeout')), false);
  assert.equal(isWechatWindowLimitError(new Error('fetch failed')), false);
  assert.equal(isPermanentWechatSendError(new Error('WeChat send failed: ret=-1 invalid request')), true);
  assert.equal(isPermanentWechatSendError(limitError()), false);
});

test('queues beyond the continuous-send window and flushes after inbound', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let cursor = 'm0';
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      sent.push(text);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  for (let i = 1; i <= 10; i += 1) {
    const result = await queue.sendText(`消息-${i}`);
    assert.equal(result.ret, 0);
    assert.equal(result.queued, undefined);
  }
  assert.equal(sent.length, 10);
  const overflow = await queue.sendText('消息-11');
  assert.deepEqual(overflow, { ret: 0, queued: true });
  assert.equal(sent.length, 10);
  assert.equal(queue.status().pending, 1);
  cursor = 'm1';
  queue.noteInbound('m1');
  await waitFor(() => queue.status().pending === 0);
  assert.deepEqual(sent.slice(10), ['消息-11']);
  await queue.close();
});

test('queues the message when sendmessage returns ret=-2 prepare failed', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let cursor = 'm0';
  let limited = true;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      if (limited) throw limitError();
      sent.push(text);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  const result = await queue.sendText('站点部署通知');
  assert.deepEqual(result, { ret: 0, queued: true });
  assert.equal(sent.length, 0);
  assert.equal(queue.status().pending, 1);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'queue.json'), 'utf8'));
  assert.equal(saved.items.length, 1);
  assert.equal(saved.items[0].text, '站点部署通知');
  assert.equal(saved.window.count, 10);
  limited = false;
  cursor = 'm1';
  queue.noteInbound('m1');
  await waitFor(() => queue.status().pending === 0);
  assert.deepEqual(sent, ['站点部署通知']);
});

test('detects a new inbound message by polling the state cursor', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let cursor = 'm0';
  let limited = true;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      if (limited) throw limitError();
      sent.push(text);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  await queue.sendText('排队通知');
  assert.equal(sent.length, 0);
  limited = false;
  cursor = 'm1';
  await waitFor(() => queue.status().pending === 0);
  assert.deepEqual(sent, ['排队通知']);
});

test('persists queued text and image items and restores their order', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'queue.json');
  let cursor = 'm0';
  const first = createOutboundQueue({
    file,
    readInboundCursor: () => cursor,
    sendText: async () => {
      throw limitError();
    },
    sendImage: async () => {
      throw limitError();
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => first.close());
  await first.sendText('第一段');
  const imageBytes = Buffer.from('fake-image-bytes');
  const queuedImage = await first.sendImage(imageBytes, { filename: 'shot.png', mimeType: 'image/png' });
  assert.equal(queuedImage.queued, true);
  assert.equal(queuedImage.response.ret, 0);
  await first.sendText('第二段');
  await first.close();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(stored.items.length, 3);
  assert.deepEqual(stored.items.map((item) => item.kind), ['text', 'image', 'text']);

  const delivered = [];
  cursor = 'm1';
  const second = createOutboundQueue({
    file,
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      delivered.push(['text', text]);
      return { ret: 0 };
    },
    sendImage: async (data, options) => {
      delivered.push(['image', data.toString('utf8'), options.filename, options.mimeType]);
      return { response: { ret: 0 } };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => second.close());
  const status = await second.flush();
  assert.equal(status.pending, 0);
  assert.deepEqual(delivered, [
    ['text', '第一段'],
    ['image', 'fake-image-bytes', 'shot.png', 'image/png'],
    ['text', '第二段']
  ]);
});

test('queues and persists file attachments and restores them in order', async (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'queue.json');
  let cursor = 'm0';
  const first = createOutboundQueue({
    file,
    readInboundCursor: () => cursor,
    sendText: async () => {
      throw limitError();
    },
    sendFile: async () => {
      throw limitError();
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => first.close());
  const payload = Buffer.from('PK\u0003\u0004fake-zip-bytes');
  await first.sendText('附件如下');
  const queued = await first.sendFile(payload, { filename: 'demo-archive.zip', mimeType: 'application/zip' });
  assert.equal(queued.queued, true);
  assert.equal(queued.response.ret, 0);
  assert.equal(queued.filename, 'demo-archive.zip');
  assert.equal(queued.rawsize, payload.length);
  await first.sendText('压缩包已发送');
  await first.close();
  const stored = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(stored.items.map((item) => item.kind), ['text', 'file', 'text']);
  assert.equal(stored.items[1].filename, 'demo-archive.zip');
  assert.equal(stored.items[1].mimeType, 'application/zip');
  assert.equal(Buffer.from(stored.items[1].data, 'base64').toString('utf8'), payload.toString('utf8'));

  const delivered = [];
  cursor = 'm1';
  const second = createOutboundQueue({
    file,
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      delivered.push(['text', text]);
      return { ret: 0 };
    },
    sendFile: async (data, options) => {
      delivered.push(['file', data.toString('utf8'), options.filename, options.mimeType]);
      return { response: { ret: 0 } };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => second.close());
  const status = await second.flush();
  assert.equal(status.pending, 0);
  assert.deepEqual(delivered, [
    ['text', '附件如下'],
    ['file', payload.toString('utf8'), 'demo-archive.zip', 'application/zip'],
    ['text', '压缩包已发送']
  ]);
});

test('drops queued file after permanent ret=-1 error and keeps following items', async (t) => {
  const dir = tempDir(t);
  const delivered = [];
  let cursor = 'm0';
  let limited = true;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      if (limited) throw limitError();
      delivered.push(['text', text]);
      return { ret: 0 };
    },
    sendFile: async (data, options) => {
      if (limited) throw limitError();
      const error = new Error('WeChat file send failed: ret=-1 invalid request');
      error.ret = -1;
      throw error;
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  await queue.sendFile(Buffer.from('bad'), { filename: 'bad.zip', mimeType: 'application/zip' });
  await queue.sendText('后续消息');
  limited = false;
  cursor = 'm1';
  await queue.flush();
  assert.equal(queue.status().pending, 0);
  assert.deepEqual(delivered, [['text', '后续消息']]);
});

test('non-limit errors are thrown without queueing and queued transient errors retry', async (t) => {
  const dir = tempDir(t);
  let cursor = 'm0';
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async () => {
      throw new Error('fetch failed');
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  await assert.rejects(() => queue.sendText('直接发送失败'), /fetch failed/);
  assert.equal(queue.status().pending, 0);
  await queue.close();

  const retryDir = tempDir(t);
  let retryCursor = 'm0';
  let calls = 0;
  let delivered = false;
  const text = [];
  const retryQueue = createOutboundQueue({
    file: path.join(retryDir, 'queue.json'),
    readInboundCursor: () => retryCursor,
    sendText: async (value) => {
      calls += 1;
      if (calls === 1) throw limitError();
      if (!delivered && calls === 2) throw new Error('temporary network error');
      text.push(value);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => retryQueue.close());
  await retryQueue.sendText('需要重试');
  assert.equal(retryQueue.status().pending, 1);
  retryCursor = 'm1';
  await retryQueue.flush();
  assert.equal(calls, 2);
  assert.equal(retryQueue.status().pending, 1);
  delivered = true;
  await retryQueue.flush();
  assert.deepEqual(text, ['需要重试']);
  assert.equal(retryQueue.status().pending, 0);
});

test('flushes queued text backlog as one merged message and keeps window room for fresh replies', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let cursor = 'm0';
  let limited = false;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      if (limited) throw limitError();
      sent.push(text);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  const backlog = [];
  for (let i = 1; i <= 12; i += 1) {
    const text = `通知-${i}`;
    if (i > 10) backlog.push(text);
    const result = await queue.sendText(text);
    assert.equal(result.queued, i > 10 ? true : undefined);
  }
  assert.equal(sent.length, 10);
  assert.equal(queue.status().pending, 2);
  limited = false;
  cursor = 'm1';
  await queue.flush();
  assert.equal(sent.length, 11);
  assert.equal(sent[10], backlog.join('\n\n'));
  assert.equal(queue.status().pending, 0);
  assert.equal(queue.status().windowCount, 1);
  const fresh = await queue.sendText('新的回复');
  assert.equal(fresh.queued, undefined);
  assert.equal(sent.length, 12);
  assert.equal(sent[11], '新的回复');
});

test('merges queued text up to the merge limit and keeps image order', async (t) => {
  const dir = tempDir(t);
  const delivered = [];
  let cursor = 'm0';
  let limited = true;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    mergeLimit: 20,
    sendText: async (text) => {
      if (limited) throw limitError();
      delivered.push(['text', text]);
      return { ret: 0 };
    },
    sendImage: async (data, options) => {
      if (limited) throw limitError();
      delivered.push(['image', data.toString('utf8'), options.filename]);
      return { response: { ret: 0 } };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  await queue.sendText('AAAAAAAA');
  await queue.sendText('BBBBBBBB');
  await queue.sendText('CCCCCCCC');
  await queue.sendImage(Buffer.from('img'), { filename: 'a.png', mimeType: 'image/png' });
  await queue.sendText('DDDDDDDD');
  limited = false;
  cursor = 'm1';
  await queue.flush();
  assert.equal(queue.status().pending, 0);
  assert.deepEqual(delivered, [
    ['text', 'AAAAAAAA\n\nBBBBBBBB'],
    ['text', 'CCCCCCCC'],
    ['image', 'img', 'a.png'],
    ['text', 'DDDDDDDD']
  ]);
  assert.equal(queue.status().windowCount, 4);
});

test('permanent error on a merged backlog falls back to sending each text individually', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  const dropped = [];
  let cursor = 'm0';
  let limited = true;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      if (limited) throw limitError();
      if (text.includes('\n\n')) {
        const error = new Error('WeChat send failed: ret=-1 invalid request');
        error.ret = -1;
        throw error;
      }
      if (text === '坏消息') {
        const error = new Error('WeChat send failed: ret=-1 invalid request');
        error.ret = -1;
        throw error;
      }
      sent.push(text);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: { log() {}, warn() {}, error(message) { dropped.push(message); } }
  });
  t.after(() => queue.close());
  await queue.sendText('消息一');
  await queue.sendText('坏消息');
  await queue.sendText('消息二');
  limited = false;
  cursor = 'm1';
  await queue.flush();
  assert.equal(queue.status().pending, 0);
  assert.deepEqual(sent, ['消息一', '消息二']);
  assert.equal(queue.status().windowCount, 2);
  assert.ok(dropped.some((line) => line.includes('retrying 3 items individually')));
  assert.ok(dropped.some((line) => line.includes('dropped queued text message')));
});

test('window limit during merged backlog flush keeps every queued item', async (t) => {
  const dir = tempDir(t);
  const sent = [];
  let cursor = 'm0';
  let limited = true;
  const queue = createOutboundQueue({
    file: path.join(dir, 'queue.json'),
    readInboundCursor: () => cursor,
    sendText: async (text) => {
      if (limited) throw limitError();
      sent.push(text);
      return { ret: 0 };
    },
    pollMs: 10,
    probeMs: 60000,
    retryMs: 10,
    log: silentLog
  });
  t.after(() => queue.close());
  await queue.sendText('甲');
  await queue.sendText('乙');
  await queue.sendText('丙');
  assert.equal(queue.status().pending, 3);
  await queue.flush();
  assert.equal(queue.status().pending, 3);
  assert.equal(queue.status().windowCount, 10);
  assert.deepEqual(sent, []);
  limited = false;
  cursor = 'm2';
  await queue.flush();
  assert.equal(queue.status().pending, 0);
  assert.deepEqual(sent, ['甲\n\n乙\n\n丙']);
});
