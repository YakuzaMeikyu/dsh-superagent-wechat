import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

const IMAGE_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif']
]);
const DEFAULT_LIMITS = { maxImages: 20, maxImageBytes: 5 * 1024 * 1024, maxTotalBytes: 16 * 1024 * 1024 };
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', 'coverage', 'docs']);

function readDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}

function walkImages(dir, out = []) {
  for (const entry of readDir(dir)) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!entry.name.startsWith('.') && !SKIP_DIRS.has(entry.name)) walkImages(full, out);
    } else if (entry.isFile() && IMAGE_MIME.has(path.extname(entry.name).toLowerCase())) {
      out.push(full);
    }
  }
  return out;
}

function gitList(repo, args) {
  try {
    const raw = execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10000,
      maxBuffer: 16 * 1024 * 1024
    });
    return raw.split('\0').filter(Boolean);
  } catch {
    return null;
  }
}

function evidenceDirs(ticketDir) {
  const repos = [ticketDir];
  for (const entry of readDir(ticketDir)) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    repos.push(path.join(ticketDir, entry.name));
  }
  const roots = [];
  const seen = new Set();
  for (const repo of repos) {
    const evidence = path.join(repo, 'docs', 'evidence');
    let stat;
    try {
      stat = fs.statSync(evidence);
    } catch {
      continue;
    }
    if (!stat.isDirectory()) continue;
    const real = fs.realpathSync(evidence);
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push({ repo, evidence });
  }
  return roots;
}

export function collectEvidenceImages(ticketDir, options = {}) {
  if (typeof ticketDir !== 'string' || !ticketDir) return { images: [], skipped: [] };
  const limits = { ...DEFAULT_LIMITS, ...options };
  const candidates = [];
  const skipped = [];
  for (const { repo, evidence } of evidenceDirs(ticketDir)) {
    const files = walkImages(evidence);
    if (!files.length) continue;
    const trackedRaw = gitList(repo, ['ls-files', '-z', '--', 'docs/evidence']);
    if (trackedRaw === null) {
      skipped.push({ file: repo, reason: 'git-unavailable' });
      continue;
    }
    const tracked = new Set(trackedRaw.map(item => path.resolve(repo, item)));
    const modifiedRaw = gitList(repo, ['diff', '--name-only', '-z', 'HEAD', '--', 'docs/evidence']) ?? [];
    const modified = new Set(modifiedRaw.map(item => path.resolve(repo, item)));
    for (const file of files) {
      const abs = path.resolve(file);
      if (tracked.has(abs) && !modified.has(abs)) continue;
      candidates.push(abs);
    }
  }
  const entries = [];
  for (const file of candidates) {
    try {
      const stat = fs.statSync(file);
      if (stat.isFile()) entries.push({ file, stat });
    } catch {}
  }
  entries.sort((a, b) => a.stat.mtimeMs - b.stat.mtimeMs || a.file.localeCompare(b.file));
  const images = [];
  const seenKeys = new Set();
  let total = 0;
  for (const { file, stat } of entries) {
    if (images.length >= limits.maxImages) {
      skipped.push({ file, reason: 'max-images' });
      continue;
    }
    if (stat.size === 0) {
      skipped.push({ file, reason: 'empty' });
      continue;
    }
    if (stat.size > limits.maxImageBytes) {
      skipped.push({ file, reason: 'too-large' });
      continue;
    }
    if (total + stat.size > limits.maxTotalBytes) {
      skipped.push({ file, reason: 'total-limit' });
      continue;
    }
    let data;
    try {
      data = fs.readFileSync(file);
    } catch {
      skipped.push({ file, reason: 'unreadable' });
      continue;
    }
    if (data.length !== stat.size) {
      skipped.push({ file, reason: 'changed-during-read' });
      continue;
    }
    const key = crypto.createHash('sha256').update(data).digest('hex');
    if (seenKeys.has(key)) {
      skipped.push({ file, reason: 'duplicate' });
      continue;
    }
    seenKeys.add(key);
    images.push({
      key,
      path: file,
      filename: path.basename(file),
      mimeType: IMAGE_MIME.get(path.extname(file).toLowerCase()),
      bytes: data.length,
      data
    });
    total += data.length;
  }
  return { images, skipped };
}

export function isReadyResult(ticket) {
  if (!ticket) return false;
  const report = Array.isArray(ticket.assignments)
    ? ticket.assignments.findLast(assignment => assignment?.report)?.report
    : undefined;
  if (report?.state === 'ready') return true;
  return ticket.ended?.outcome === 'merged' || ticket.ended?.outcome === 'completed';
}

export function createOutboundSender({ source, sendText, sendImage, collect = collectEvidenceImages, log }) {
  const sentImages = new Map();
  const progress = new Map();

  async function pushEvidence(message) {
    if (!message || message.kind !== 'reply' || typeof message.ticketId !== 'string') return;
    const context = typeof source === 'function' ? source() : source;
    const ticket = context?.tickets?.get?.(message.ticketId);
    if (!ticket || !isReadyResult(ticket)) return;
    const directory = ticket.execution?.directory;
    if (typeof directory !== 'string' || !directory) return;
    let images;
    try {
      images = collect(directory).images;
    } catch (error) {
      log?.warn?.(`[wechat] evidence scan failed: ${error?.message || error}`);
      return;
    }
    if (!images.length) return;
    const known = sentImages.get(ticket.id) ?? new Set();
    const fresh = images.filter(image => !known.has(image.key));
    if (!fresh.length) return;
    for (const image of fresh) {
      await sendImage(image.data, { filename: image.filename, mimeType: image.mimeType });
      known.add(image.key);
      sentImages.set(ticket.id, known);
    }
    log?.log?.(`[wechat] pushed ${fresh.length} evidence image(s) for ticket ${ticket.id}`);
  }

  return async function send(_host, message) {
    const id = typeof message?.id === 'string' && message.id ? message.id : '';
    const state = (id ? progress.get(id) : undefined) ?? { textSent: false, evidenceDone: false };
    if (id && !progress.has(id)) progress.set(id, state);
    const text = typeof message?.text === 'string' ? message.text : String(message?.text ?? '');
    if (text && !state.textSent) {
      await sendText(text);
      state.textSent = true;
    }
    if (!state.evidenceDone) {
      await pushEvidence(message);
      state.evidenceDone = true;
    }
    if (id) progress.delete(id);
    return 'sent';
  };
}
