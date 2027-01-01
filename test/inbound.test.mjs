import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-inbound-test-'));
process.env.DSH_WECHAT_CLAWBOT_DIR = ROOT;
process.env.DSH_WECHAT_MEDIA_HOLD_MS = '20';

const {
  createInboundHold,
  decryptAesEcb,
  detectImageExtension,
  downloadWechatImage,
  extractImageItems,
  extractMessageText,
  parseAesKey,
  processUpdates,
  saveInboundImage,
  triggerFromInboundEntry,
  triggerFromMessage,
  wechatImageKeys,
  wechatKind
} = await import('../index.js');

const originalFetch = globalThis.fetch;

function pngBytes() {
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    Buffer.from('wechat-inbound-image-payload')
  ]);
}

function encryptAesEcb(plaintext, key) {
  const cipher = crypto.createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

function mediaFor(plaintext, key) {
  const encrypted = encryptAesEcb(plaintext, key);
  return {
    encrypted,
    media: {
      encrypt_query_param: 'encrypted-query-param',
      aes_key: Buffer.from(key.toString('hex')).toString('base64'),
      encrypt_type: 1
    }
  };
}

function imageMessage(id, media, extra = {}) {
  return {
    message_id: id,
    message_type: 1,
    from_user_id: 'owner',
    context_token: 'context-token',
    create_time_ms: 1767000000000,
    item_list: [{ type: 2, image_item: { media, mid_size: 128 } }, ...(extra.items || [])]
  };
}

function resetState() {
  fs.writeFileSync(path.join(ROOT, 'state.json'), JSON.stringify({ getUpdatesBuf: '', contextTokens: {}, seen: [], lastUserId: '' }), { mode: 0o600 });
}

test.after(() => {
  globalThis.fetch = originalFetch;
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('detectImageExtension recognizes common image signatures', () => {
  assert.equal(detectImageExtension(pngBytes()), 'png');
  assert.equal(detectImageExtension(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 5, 6, 7, 8])), 'jpg');
  assert.equal(detectImageExtension(Buffer.from('GIF89a______')), 'gif');
  assert.equal(detectImageExtension(Buffer.from('RIFF____WEBP')), 'webp');
  assert.equal(detectImageExtension(Buffer.from('short')), 'jpg');
});

test('parseAesKey accepts base64 raw and base64 hex keys', () => {
  const key = crypto.randomBytes(16);
  assert.deepEqual(parseAesKey({ aes_key: key.toString('base64') }), key);
  assert.deepEqual(parseAesKey({ aes_key: Buffer.from(key.toString('hex')).toString('base64') }), key);
  assert.equal(parseAesKey({ aes_key: 'not-a-key' }), null);
  assert.equal(parseAesKey({}), null);
});

test('downloadWechatImage downloads, decrypts and enforces media references', async (t) => {
  const key = crypto.randomBytes(16);
  const plaintext = pngBytes();
  const { encrypted, media } = mediaFor(plaintext, key);
  const seenUrls = [];
  globalThis.fetch = async (url) => {
    seenUrls.push(String(url));
    return new Response(encrypted, { status: 200 });
  };
  t.after(() => { globalThis.fetch = originalFetch; });

  const result = await downloadWechatImage(media, 'https://cdn.example.test/c2c/', undefined);
  assert.deepEqual(result, plaintext);
  assert.equal(seenUrls[0], 'https://cdn.example.test/c2c/download?encrypted_query_param=encrypted-query-param');

  await assert.rejects(() => downloadWechatImage({ aes_key: media.aes_key }, 'https://cdn.example.test/c2c'), /no download reference/);
  await assert.rejects(() => downloadWechatImage({ encrypt_query_param: 'x', aes_key: 'bad' }, 'https://cdn.example.test/c2c'), /no usable AES key/);
  globalThis.fetch = async () => new Response('missing', { status: 404 });
  await assert.rejects(() => downloadWechatImage(media, 'https://cdn.example.test/c2c'), /HTTP 404/);
  const callsBefore = seenUrls.length;
  assert.equal(callsBefore, 1);
});

test('downloadWechatImage retries transient CDN failures', async () => {
  const key = crypto.randomBytes(16);
  const plaintext = pngBytes();
  const { encrypted, media } = mediaFor(plaintext, key);
  let calls = 0;
  globalThis.fetch = async () => {
    calls += 1;
    if (calls < 3) return new Response('busy', { status: 503 });
    return new Response(encrypted, { status: 200 });
  };
  try {
    const result = await downloadWechatImage(media, 'https://cdn.example.test/c2c');
    assert.deepEqual(result, plaintext);
    assert.equal(calls, 3);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('wechat image keys and trigger text keep the image marker and file path', () => {
  const saved = saveInboundImage(pngBytes(), '7000000000000000001', 0);
  const trigger = triggerFromInboundEntry({
    messageId: '7000000000000000002',
    at: '2026-12-28T11:00:00.000Z',
    text: '看看这张图',
    images: [saved],
    failures: [],
    wechatSenderId: 'owner'
  }, { ilinkUserId: 'owner' });
  assert.equal(trigger.id, 'wechat-message-7000000000000000002');
  assert.equal(trigger.channel.thread, 'wechat:7000000000000000002');
  assert.equal(trigger.meta.messageId, '7000000000000000002');
  assert.match(trigger.text, /^看看这张图\n\[Image: wx_7000000000000000001_0_png\] 文件已保存到: /);
  assert.deepEqual(wechatImageKeys(trigger.text), [saved.key]);
  assert.ok(fs.existsSync(saved.path));
  assert.deepEqual(fs.readFileSync(saved.path), pngBytes());
});

test('buildInboundText reports failed image downloads', () => {
  const trigger = triggerFromMessage({
    message_id: '7000000000000000003',
    create_time_ms: 1767000000001,
    from_user_id: 'owner',
    item_list: [{ type: 1, text_item: { text: '图挂了' } }]
  }, { ilinkUserId: 'owner' }, { failures: ['HTTP 404'] });
  assert.match(trigger.text, /图挂了/);
  assert.match(trigger.text, /\[收到图片 - 下载失败\] \(HTTP 404\)/);
  assert.deepEqual(wechatImageKeys(trigger.text), []);
  assert.equal(trigger.at, new Date(1767000000001).toISOString());
});

test('extractMessageText and extractImageItems read text, voice and image items', () => {
  const message = {
    item_list: [
      { type: 1, text_item: { text: 'hello' } },
      { type: 2, image_item: { media: { encrypt_query_param: 'a', aes_key: 'b' } } },
      { type: 3, voice_item: { text: 'voice' } }
    ]
  };
  assert.equal(extractMessageText(message), 'hello');
  assert.equal(extractImageItems(message).length, 1);
  assert.equal(extractMessageText({ item_list: [{ type: 3, voice_item: { text: 'voice' } }] }), 'voice');
  assert.equal(extractMessageText({ item_list: [{ type: 2 }] }), '');
});

test('createInboundHold merges a held image with the next text message once', async () => {
  const delivered = [];
  const hold = createInboundHold({
    deliver: async (entry) => { delivered.push(entry); },
    holdMs: 40,
    log: { error: () => {} }
  });
  const image = saveInboundImage(pngBytes(), '7000000000000000004', 0);
  await hold.accept({ messageId: '7000000000000000004', at: '2026-12-28T11:01:00.000Z', text: '', images: [image], failures: [], wechatSenderId: 'owner' });
  assert.equal(delivered.length, 0);
  assert.equal(hold.pendingImages(), 1);
  await hold.accept({ messageId: '7000000000000000005', at: '2026-12-28T11:01:02.000Z', text: '这是什么', images: [], failures: [], wechatSenderId: 'owner' });
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].messageId, '7000000000000000005');
  assert.equal(delivered[0].text, '这是什么');
  assert.deepEqual(delivered[0].images.map((item) => item.key), [image.key]);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(delivered.length, 1);
});

test('createInboundHold delivers an image-only message after the hold window and flush clears it', async () => {
  const delivered = [];
  const hold = createInboundHold({
    deliver: async (entry) => { delivered.push(entry); },
    holdMs: 20,
    log: { error: () => {} }
  });
  const image = saveInboundImage(pngBytes(), '7000000000000000006', 0);
  await hold.accept({ messageId: '7000000000000000006', at: '2026-12-28T11:02:00.000Z', text: '', images: [image], failures: [], wechatSenderId: 'owner' });
  await new Promise((resolve) => setTimeout(resolve, 60));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].messageId, '7000000000000000006');
  assert.deepEqual(delivered[0].images.map((item) => item.key), [image.key]);

  await hold.accept({ messageId: '7000000000000000007', at: '2026-12-28T11:03:00.000Z', text: '', images: [saveInboundImage(pngBytes(), '7000000000000000007', 0)], failures: [], wechatSenderId: 'owner' });
  await hold.flush();
  assert.equal(delivered.length, 2);
  assert.equal(delivered[1].messageId, '7000000000000000007');
});

test('processUpdates receives, saves and merges WeChat images into triggers', async (t) => {
  resetState();
  const key = crypto.randomBytes(16);
  const plaintext = pngBytes();
  const { encrypted, media } = mediaFor(plaintext, key);
  globalThis.fetch = async () => new Response(encrypted, { status: 200 });
  t.after(() => { globalThis.fetch = originalFetch; });

  const account = { ilinkUserId: 'owner', cdnBaseUrl: 'https://cdn.example.test/c2c' };
  const delivered = [];
  const ctx = { receive: async (trigger) => { delivered.push(trigger); } };
  const hold = createInboundHold({
    deliver: async (entry) => { delivered.push(triggerFromInboundEntry(entry, account)); },
    holdMs: 20,
    log: { error: () => {} }
  });
  const controller = new AbortController();

  await processUpdates(ctx, ctx, account, {
    get_updates_buf: 'cursor-1',
    msgs: [imageMessage('7000000000000000008', media)]
  }, controller.signal, hold);
  assert.equal(delivered.length, 0);

  await processUpdates(ctx, ctx, account, {
    get_updates_buf: 'cursor-2',
    msgs: [{
      message_id: '7000000000000000009',
      message_type: 1,
      from_user_id: 'owner',
      context_token: 'context-token',
      create_time_ms: 1767000000100,
      item_list: [{ type: 1, text_item: { text: '帮我看下这个报错' } }]
    }]
  }, controller.signal, hold);
  assert.equal(delivered.length, 1);
  const trigger = delivered[0];
  assert.equal(trigger.id, 'wechat-message-7000000000000000009');
  assert.match(trigger.text, /^帮我看下这个报错\n\[Image: wx_7000000000000000008_0_png\]/);
  assert.equal(wechatImageKeys(trigger.text).length, 1);
  const imagePath = path.join(ROOT, 'inbound-images', wechatImageKeys(trigger.text)[0]);
  assert.ok(fs.existsSync(imagePath));
  assert.deepEqual(fs.readFileSync(imagePath), plaintext);
  const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'state.json'), 'utf8'));
  assert.ok(state.seen.includes('7000000000000000008'));
  assert.ok(state.seen.includes('7000000000000000009'));
  assert.equal(state.getUpdatesBuf, 'cursor-2');
  assert.equal(state.contextTokens.owner, 'context-token');
});

test('processUpdates reports image download failures instead of dropping the message', async (t) => {
  resetState();
  const key = crypto.randomBytes(16);
  const { media } = mediaFor(pngBytes(), key);
  globalThis.fetch = async () => new Response('missing', { status: 404 });
  t.after(() => { globalThis.fetch = originalFetch; });

  const account = { ilinkUserId: 'owner', cdnBaseUrl: 'https://cdn.example.test/c2c' };
  const delivered = [];
  const ctx = { receive: async (trigger) => { delivered.push(trigger); } };
  const hold = createInboundHold({
    deliver: async (entry) => { delivered.push(triggerFromInboundEntry(entry, account)); },
    holdMs: 10,
    log: { error: () => {} }
  });
  await processUpdates(ctx, ctx, account, {
    get_updates_buf: 'cursor-fail',
    msgs: [imageMessage('7000000000000000010', media)]
  }, new AbortController().signal, hold);
  await hold.flush();
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /\[收到图片 - 下载失败\] \(WeChat image CDN download failed: HTTP 404\)/);
});

test('processUpdates delivers a combined text and image message immediately', async (t) => {
  resetState();
  const key = crypto.randomBytes(16);
  const plaintext = pngBytes();
  const { encrypted, media } = mediaFor(plaintext, key);
  globalThis.fetch = async () => new Response(encrypted, { status: 200 });
  t.after(() => { globalThis.fetch = originalFetch; });

  const account = { ilinkUserId: 'owner', cdnBaseUrl: 'https://cdn.example.test/c2c' };
  const delivered = [];
  const ctx = { receive: async (trigger) => { delivered.push(trigger); } };
  await processUpdates(ctx, ctx, account, {
    get_updates_buf: 'cursor-combined',
    msgs: [{
      message_id: '7000000000000000011',
      message_type: 1,
      from_user_id: 'owner',
      create_time_ms: 1767000000200,
      item_list: [
        { type: 1, text_item: { text: '截个图' } },
        { type: 2, image_item: { media } }
      ]
    }]
  }, new AbortController().signal, null);
  assert.equal(delivered.length, 1);
  assert.match(delivered[0].text, /^截个图\n\[Image: wx_7000000000000000011_0_png\]/);
});

test('wechat thread context exposes triggers and reads saved images as attachments', async () => {
  const saved = saveInboundImage(pngBytes(), '7000000000000000012', 0);
  const trigger = triggerFromInboundEntry({
    messageId: '7000000000000000012',
    at: '2026-12-28T11:05:00.000Z',
    text: '这张图是什么',
    images: [saved],
    failures: [],
    wechatSenderId: 'owner'
  }, { ilinkUserId: 'owner' });
  const context = wechatKind.threadContext;
  assert.equal(context.messageId(trigger), '7000000000000000012');
  assert.deepEqual(context.images(trigger.text), [saved.key]);
  const thread = await context.read({}, trigger, 'thread');
  assert.equal(thread.messages.length, 1);
  assert.equal(thread.messages[0].id, '7000000000000000012');
  assert.equal(thread.messages[0].text, trigger.text);
  const parent = await context.read({}, trigger, 'parent');
  assert.deepEqual(parent.messages, []);

  const savedInputs = [];
  const attachments = {
    imageLimits: { maxImageBytes: 1024 * 1024, maxMessageImageBytes: 1024 * 1024 },
    saveImage: async (input) => {
      savedInputs.push(input);
      return { id: 'attachment-1' };
    }
  };
  const llm = { resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }) };
  const agent = {
    options: { provider: 'provider-a', model: 'model-a' },
    ctx: {
      get: (name) => name === 'attachments' ? attachments : name === 'llm' ? llm : undefined
    }
  };
  const result = await context.image(agent, {}, trigger, { id: '7000000000000000012', text: trigger.text }, saved.key, ROOT, new AbortController().signal);
  assert.equal(result.source_message_id, '7000000000000000012');
  assert.equal(result.image_key, saved.key);
  assert.deepEqual(result.image, { id: 'attachment-1' });
  assert.equal(savedInputs.length, 1);
  assert.equal(savedInputs[0].mediaType, 'image/png');
  assert.equal(savedInputs[0].name, saved.key);
  assert.deepEqual(savedInputs[0].data, pngBytes());

  await assert.rejects(
    () => context.image(agent, {}, trigger, { id: '7000000000000000012', text: trigger.text }, 'wx_7000000000000000012_1_png', ROOT, new AbortController().signal),
    /Choose an image key from this source message/
  );
  const missingKey = 'wx_7000000000000000012_9_png';
  const missingText = `${trigger.text}\n[Image: ${missingKey}] 文件已保存到: /tmp/missing.png`;
  await assert.rejects(
    () => context.image(agent, {}, { ...trigger, text: missingText }, { id: '7000000000000000012', text: missingText }, missingKey, ROOT, new AbortController().signal),
    /ENOENT/
  );

  const textOnly = { ...trigger, text: '没有图片' };
  await assert.rejects(
    () => context.image(agent, {}, textOnly, { id: '7000000000000000012', text: '没有图片' }, saved.key, ROOT, new AbortController().signal),
    /Choose an image key from this source message/
  );
});

test('wechat thread context reports missing images and unsupported models', async () => {
  const context = wechatKind.threadContext;
  const trigger = triggerFromInboundEntry({
    messageId: '7000000000000000013',
    at: '2026-12-28T11:06:00.000Z',
    text: '看不到的图',
    images: [{ key: 'wx_7000000000000000013_0_png', path: '/tmp/missing.png' }],
    failures: [],
    wechatSenderId: 'owner'
  }, { ilinkUserId: 'owner' });
  const attachmentCalls = [];
  const attachments = {
    imageLimits: { maxImageBytes: 1024, maxMessageImageBytes: 1024 },
    saveImage: async (input) => { attachmentCalls.push(input); return { id: 'never' }; }
  };
  const textOnlyLlm = { resolveModelInfo: async () => ({ inputModalities: ['text'] }) };
  const agent = {
    options: { provider: 'provider-a', model: 'model-a' },
    ctx: { get: (name) => name === 'attachments' ? attachments : name === 'llm' ? textOnlyLlm : undefined }
  };
  await assert.rejects(
    () => context.image(agent, {}, trigger, { id: '7000000000000000013', text: trigger.text }, 'wx_7000000000000000013_0_png', ROOT, new AbortController().signal),
    /does not support image input/
  );
  assert.equal(attachmentCalls.length, 0);

  await assert.rejects(
    () => context.image({ ...agent, ctx: { get: (name) => name === 'attachments' ? attachments : undefined } }, {}, trigger, { id: '7000000000000000013', text: trigger.text }, 'wx_7000000000000000013_0_png', ROOT, new AbortController().signal),
    /current model route is unresolved/
  );
});
