import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const WECHAT_WINDOW_LIMIT = 10;

export function isWechatWindowLimitError(error) {
  if (!error || typeof error !== 'object') return false;
  const ret = error.ret ?? error.errcode;
  const numeric = Number(ret);
  if (numeric === -2) {
    const detail = String(error.errmsg ?? error.message ?? '');
    if (/prepare failed/i.test(detail)) return true;
  }
  const message = String(error.message ?? error);
  return /\b(?:ret|errcode)=-2\b/i.test(message) && /prepare failed/i.test(message);
}

export function isPermanentWechatSendError(error) {
  if (!error || typeof error !== 'object') return false;
  const ret = Number(error.ret ?? error.errcode);
  if (ret === -1) return true;
  const message = String(error.message ?? error);
  return /\b(?:ret|errcode)=-1\b/i.test(message) || /invalid request/i.test(message);
}

function errorText(error) {
  return error instanceof Error ? error.message : String(error ?? '');
}

function emptyState() {
  return { window: { count: 0, cursor: '' }, items: [] };
}

function normalizeState(raw, limit) {
  const state = emptyState();
  if (!raw || typeof raw !== 'object') return state;
  if (raw.window && typeof raw.window === 'object') {
    const count = Number(raw.window.count);
    state.window.count = Number.isInteger(count) ? Math.max(0, Math.min(limit, count)) : 0;
    state.window.cursor = typeof raw.window.cursor === 'string' ? raw.window.cursor : '';
  }
  if (Array.isArray(raw.items)) {
    for (const item of raw.items) {
      if (!item || typeof item !== 'object') continue;
      const id = typeof item.id === 'string' && item.id ? item.id : crypto.randomUUID();
      const createdAt = typeof item.createdAt === 'string' ? item.createdAt : '';
      if (item.kind === 'text' && typeof item.text === 'string') {
        state.items.push({ id, kind: 'text', text: item.text, createdAt });
      } else if ((item.kind === 'image' || item.kind === 'file') && typeof item.data === 'string' && item.data) {
        state.items.push({
          id,
          kind: item.kind,
          data: item.data,
          filename: typeof item.filename === 'string' ? item.filename : '',
          mimeType: typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'application/octet-stream',
          createdAt
        });
      }
    }
  }
  return state;
}

export function createOutboundQueue(options = {}) {
  const file = options.file;
  if (typeof file !== 'string' || !file) throw new Error('outbound queue requires a file path');
  const sendText = options.sendText;
  const sendImage = options.sendImage;
  const sendFile = options.sendFile;
  const readInboundCursor = typeof options.readInboundCursor === 'function' ? options.readInboundCursor : () => '';
  const windowLimit = Number.isInteger(options.windowLimit) && options.windowLimit > 0 ? options.windowLimit : WECHAT_WINDOW_LIMIT;
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : 5000;
  const probeMs = Number.isFinite(options.probeMs) && options.probeMs > 0 ? options.probeMs : 60000;
  const retryMs = Number.isFinite(options.retryMs) && options.retryMs > 0 ? options.retryMs : 5000;
  const maxItems = Number.isInteger(options.maxItems) && options.maxItems > 0 ? options.maxItems : 100;
  const mergeLimit = Number.isInteger(options.mergeLimit) && options.mergeLimit > 0 ? options.mergeLimit : 3000;
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const log = options.log ?? console;

  let state = emptyState();
  let loaded = false;
  let timer = null;
  let lastProbeAt = 0;
  let lock = Promise.resolve();

  function exclusive(task) {
    const run = lock.then(task, task);
    lock = run.then(() => undefined, () => undefined);
    return run;
  }

  function writeLog(level, message) {
    const fn = log?.[level] || log?.error || log?.log;
    if (typeof fn === 'function') fn.call(log, message);
  }

  function load() {
    if (loaded) return;
    loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      state = normalizeState(raw, windowLimit);
    } catch (error) {
      if (error && error.code !== 'ENOENT') {
        writeLog('warn', `[wechat-queue] ignored unreadable queue file: ${errorText(error)}`);
      }
      state = emptyState();
    }
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.tmp-${process.pid}-${now()}-${crypto.randomBytes(4).toString('hex')}`;
      fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 });
      fs.renameSync(temp, file);
      try { fs.chmodSync(file, 0o600); } catch {}
    } catch (error) {
      writeLog('error', `[wechat-queue] failed to persist queue: ${errorText(error)}`);
    }
  }

  function stopTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function syncWindow() {
    let cursor = '';
    try {
      cursor = String(readInboundCursor() ?? '');
    } catch {
      return false;
    }
    if (cursor && cursor !== state.window.cursor) {
      state.window.cursor = cursor;
      state.window.count = 0;
      if (state.items.length > 0) persist();
      return true;
    }
    return false;
  }

  function logQueueWait(error) {
    writeLog('error', `[wechat-queue] WeChat continuous-send window is full; waiting for the next inbound message (${errorText(error)})`);
  }

  function enqueue(item) {
    const entry = {
      id: crypto.randomUUID(),
      kind: item.kind,
      createdAt: new Date(now()).toISOString()
    };
    if (item.kind === 'text') {
      entry.text = String(item.text);
    } else {
      entry.data = item.data;
      entry.filename = typeof item.filename === 'string' ? item.filename : '';
      entry.mimeType = typeof item.mimeType === 'string' && item.mimeType ? item.mimeType : 'application/octet-stream';
    }
    state.items.push(entry);
    if (state.items.length > maxItems) {
      const dropped = state.items.splice(0, state.items.length - maxItems);
      writeLog('warn', `[wechat-queue] dropped ${dropped.length} oldest queued item(s) because the queue limit is ${maxItems}`);
    }
    persist();
    scheduleNext();
    return entry;
  }

  function queuedTextResponse() {
    return { ret: 0, queued: true };
  }

  function queuedImageResponse(dataLength, imageOptions) {
    return {
      filekey: '',
      rawsize: dataLength,
      filesize: 0,
      midSize: 0,
      filename: typeof imageOptions.filename === 'string' ? imageOptions.filename : '',
      mimeType: typeof imageOptions.mimeType === 'string' ? imageOptions.mimeType : '',
      response: { ret: 0, queued: true },
      queued: true
    };
  }

  function queuedFileResponse(dataLength, fileOptions) {
    return {
      filekey: '',
      rawsize: dataLength,
      filesize: 0,
      filename: typeof fileOptions.filename === 'string' ? fileOptions.filename : '',
      mimeType: typeof fileOptions.mimeType === 'string' ? fileOptions.mimeType : '',
      response: { ret: 0, queued: true },
      queued: true
    };
  }

  async function sendTextNow(text) {
    syncWindow();
    if (state.items.length > 0 || state.window.count >= windowLimit) {
      enqueue({ kind: 'text', text: String(text) });
      return queuedTextResponse();
    }
    try {
      const response = await sendText(String(text));
      state.window.count += 1;
      lastProbeAt = now();
      persist();
      scheduleNext();
      return response;
    } catch (error) {
      if (!isWechatWindowLimitError(error)) throw error;
      state.window.count = windowLimit;
      lastProbeAt = now();
      enqueue({ kind: 'text', text: String(text) });
      logQueueWait(error);
      return queuedTextResponse();
    }
  }

  async function sendImageNow(data, imageOptions = {}) {
    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw new Error('WeChat image data must be a non-empty Buffer');
    }
    syncWindow();
    const encoded = data.toString('base64');
    if (state.items.length > 0 || state.window.count >= windowLimit) {
      enqueue({
        kind: 'image',
        data: encoded,
        filename: typeof imageOptions.filename === 'string' ? imageOptions.filename : '',
        mimeType: typeof imageOptions.mimeType === 'string' ? imageOptions.mimeType : 'application/octet-stream'
      });
      return queuedImageResponse(data.length, imageOptions);
    }
    try {
      const result = await sendImage(data, imageOptions);
      state.window.count += 1;
      lastProbeAt = now();
      persist();
      scheduleNext();
      return result;
    } catch (error) {
      if (!isWechatWindowLimitError(error)) throw error;
      state.window.count = windowLimit;
      lastProbeAt = now();
      enqueue({
        kind: 'image',
        data: encoded,
        filename: typeof imageOptions.filename === 'string' ? imageOptions.filename : '',
        mimeType: typeof imageOptions.mimeType === 'string' ? imageOptions.mimeType : 'application/octet-stream'
      });
      logQueueWait(error);
      return queuedImageResponse(data.length, imageOptions);
    }
  }

  async function sendFileNow(data, fileOptions = {}) {
    if (!Buffer.isBuffer(data) || data.length === 0) {
      throw new Error('WeChat file data must be a non-empty Buffer');
    }
    syncWindow();
    const encoded = data.toString('base64');
    const attachment = {
      kind: 'file',
      data: encoded,
      filename: typeof fileOptions.filename === 'string' ? fileOptions.filename : '',
      mimeType: typeof fileOptions.mimeType === 'string' ? fileOptions.mimeType : 'application/octet-stream'
    };
    if (state.items.length > 0 || state.window.count >= windowLimit) {
      enqueue(attachment);
      return queuedFileResponse(data.length, fileOptions);
    }
    try {
      const result = await sendFile(data, fileOptions);
      state.window.count += 1;
      lastProbeAt = now();
      persist();
      scheduleNext();
      return result;
    } catch (error) {
      if (!isWechatWindowLimitError(error)) throw error;
      state.window.count = windowLimit;
      lastProbeAt = now();
      enqueue(attachment);
      logQueueWait(error);
      return queuedFileResponse(data.length, fileOptions);
    }
  }

  function nextBatch(noMerge) {
    const head = state.items[0];
    if (noMerge || !head || head.kind !== 'text') return [head];
    const batch = [head];
    let length = head.text.length;
    for (let index = 1; index < state.items.length; index += 1) {
      const item = state.items[index];
      if (item.kind !== 'text') break;
      const nextLength = length + 2 + item.text.length;
      if (nextLength > mergeLimit) break;
      batch.push(item);
      length = nextLength;
    }
    return batch;
  }

  async function sendBatch(batch) {
    const first = batch[0];
    if (first.kind === 'text') {
      await sendText(batch.map((entry) => entry.text).join('\n\n'));
      return;
    }
    if (first.kind === 'file') {
      await sendFile(Buffer.from(first.data, 'base64'), { filename: first.filename, mimeType: first.mimeType });
      return;
    }
    await sendImage(Buffer.from(first.data, 'base64'), { filename: first.filename, mimeType: first.mimeType });
  }

  async function flushInternal(probe) {
    const reset = syncWindow();
    if (probe && state.window.count >= windowLimit) state.window.count = 0;
    let noMerge = false;
    while (state.items.length > 0 && state.window.count < windowLimit) {
      const batch = nextBatch(noMerge);
      const item = batch[0];
      try {
        await sendBatch(batch);
      } catch (error) {
        if (isWechatWindowLimitError(error)) {
          state.window.count = windowLimit;
          lastProbeAt = now();
          persist();
          logQueueWait(error);
          break;
        }
        if (isPermanentWechatSendError(error)) {
          if (batch.length > 1) {
            noMerge = true;
            writeLog('error', `[wechat-queue] merged queued text message failed permanently; retrying ${batch.length} items individually: ${errorText(error)}`);
            continue;
          }
          state.items.shift();
          persist();
          writeLog('error', `[wechat-queue] dropped queued ${item.kind} message after permanent send error: ${errorText(error)}`);
          continue;
        }
        persist();
        writeLog('error', `[wechat-queue] queued ${item.kind} message send failed; will retry: ${errorText(error)}`);
        break;
      }
      state.items.splice(0, batch.length);
      state.window.count += 1;
      lastProbeAt = now();
      persist();
      if (batch.length > 1) {
        writeLog('log', `[wechat-queue] delivered queued text message (merged ${batch.length}, ${state.items.length} remaining)`);
      } else {
        writeLog('log', `[wechat-queue] delivered queued ${item.kind} message (${state.items.length} remaining)`);
      }
    }
    if (state.items.length === 0) stopTimer();
    return reset;
  }

  function scheduleNext(delay) {
    if (timer || state.items.length === 0) return;
    const wait = Number.isFinite(delay) && delay >= 0
      ? delay
      : (state.window.count >= windowLimit ? pollMs : retryMs);
    timer = setTimeout(() => {
      timer = null;
      void tick();
    }, Math.max(0, wait));
    if (typeof timer.unref === 'function') timer.unref();
  }

  async function tick() {
    load();
    try {
      await exclusive(async () => {
        if (state.items.length === 0) return;
        const reset = syncWindow();
        if (reset) {
          await flushInternal(false);
        } else if (state.window.count < windowLimit) {
          await flushInternal(false);
        } else if (now() - lastProbeAt >= probeMs) {
          await flushInternal(true);
        }
      });
    } catch (error) {
      writeLog('error', `[wechat-queue] flush failed: ${errorText(error)}`);
    } finally {
      if (state.items.length > 0) scheduleNext();
    }
  }

  function noteInbound(cursor) {
    load();
    const value = String(cursor ?? '');
    if (!value) return;
    state.window.cursor = value;
    state.window.count = 0;
    lastProbeAt = 0;
    if (state.items.length > 0) {
      persist();
      stopTimer();
      scheduleNext(0);
    }
  }

  async function flush(probe = false) {
    load();
    await exclusive(() => flushInternal(Boolean(probe)));
    scheduleNext();
    return status();
  }

  function status() {
    load();
    return {
      pending: state.items.length,
      windowCount: state.window.count,
      cursor: state.window.cursor
    };
  }

  function close() {
    stopTimer();
  }

  return {
    sendText: (text) => {
      load();
      return exclusive(() => sendTextNow(text));
    },
    sendImage: (data, imageOptions = {}) => {
      load();
      return exclusive(() => sendImageNow(data, imageOptions));
    },
    sendFile: (data, fileOptions = {}) => {
      load();
      return exclusive(() => sendFileNow(data, fileOptions));
    },
    noteInbound,
    flush,
    status,
    close
  };
}
