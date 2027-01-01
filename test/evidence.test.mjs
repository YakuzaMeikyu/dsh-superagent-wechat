import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { collectEvidenceImages, createOutboundSender, isReadyResult } from '../evidence.mjs';

function git(dir, args) {
  return execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function initRepo(dir, files = {}) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ['init', '-q']);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(dir, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  git(dir, ['add', '.']);
  git(dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'base']);
}

async function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-evidence-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('collects only local evidence images from the ticket and fork worktrees', async t => {
  const root = await tempDir(t);
  const gitignore = 'docs/evidence/**/*.png\ndocs/evidence/**/*.jpg\ndocs/evidence/**/*.gif\n';
  initRepo(root, {
    '.gitignore': gitignore,
    'docs/evidence/ui-demo/README.md': '# demo\n',
    'docs/evidence/ui-legacy/old.png': 'old-tracked-image'
  });
  const legacy = path.join(root, 'docs/evidence/ui-legacy/old.png');
  git(root, ['add', '-f', 'docs/evidence/ui-legacy/old.png']);
  git(root, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'tracked legacy image']);
  fs.writeFileSync(path.join(root, 'docs/evidence/ui-demo/before.png'), 'before-image');
  fs.writeFileSync(path.join(root, 'docs/evidence/ui-demo/after.gif'), 'after-gif');
  fs.writeFileSync(path.join(root, 'docs/evidence/ui-demo/notes.txt'), 'not an image');
  fs.writeFileSync(path.join(root, 'docs/evidence/ui-legacy/new.jpg'), 'new-local-image');
  const fork = path.join(root, 'fork');
  initRepo(fork, { 'docs/evidence/ui-fork/README.md': '# fork\n' });
  fs.writeFileSync(path.join(fork, 'docs/evidence/ui-fork/fork.png'), 'fork-image');

  const { images, skipped } = collectEvidenceImages(root);
  const names = images.map(image => image.filename).sort();
  assert.deepEqual(names, ['after.gif', 'before.png', 'fork.png', 'new.jpg']);
  assert.equal(images.some(image => image.path === legacy), false);
  const gif = images.find(image => image.filename === 'after.gif');
  assert.equal(gif.mimeType, 'image/gif');
  assert.equal(gif.data.toString(), 'after-gif');
  assert.match(gif.key, /^[0-9a-f]{64}$/);
  assert.equal(skipped.some(item => item.file === legacy), false);
});

test('collectEvidenceImages enforces count and size limits', async t => {
  const root = await tempDir(t);
  initRepo(root, { '.gitignore': 'docs/evidence/**/*.png\n', 'docs/evidence/ui-a/README.md': '# a\n' });
  const first = path.join(root, 'docs/evidence/ui-a/a.png');
  const second = path.join(root, 'docs/evidence/ui-a/b.png');
  fs.writeFileSync(first, '12345');
  fs.writeFileSync(second, '1234567890');
  fs.utimesSync(first, new Date(1000), new Date(1000));
  fs.utimesSync(second, new Date(2000), new Date(2000));
  assert.equal(collectEvidenceImages(root, { maxImages: 1 }).images.length, 1);
  const bySize = collectEvidenceImages(root, { maxImageBytes: 6 });
  assert.deepEqual(bySize.images.map(image => image.filename), ['a.png']);
  assert.equal(bySize.skipped.find(item => item.file === second)?.reason, 'too-large');
  const byTotal = collectEvidenceImages(root, { maxTotalBytes: 6 });
  assert.deepEqual(byTotal.images.map(image => image.filename), ['a.png']);
  assert.equal(byTotal.skipped.find(item => item.file === second)?.reason, 'total-limit');
});

test('isReadyResult accepts ready, merged and completed tickets only', () => {
  assert.equal(isReadyResult({ assignments: [{ report: { state: 'ready' } }] }), true);
  assert.equal(isReadyResult({ assignments: [{ report: { state: 'progress' } }], ended: { outcome: 'merged' } }), true);
  assert.equal(isReadyResult({ assignments: [], ended: { outcome: 'completed' } }), true);
  assert.equal(isReadyResult({ assignments: [{ report: { state: 'progress' } }] }), false);
  assert.equal(isReadyResult({ assignments: [], ended: { outcome: 'dropped' } }), false);
  assert.equal(isReadyResult(undefined), false);
});

async function senderFixture(t) {
  const root = await tempDir(t);
  initRepo(root, { '.gitignore': 'docs/evidence/**/*.png\n', 'docs/evidence/ui-a/README.md': '# a\n' });
  const image = path.join(root, 'docs/evidence/ui-a/before.png');
  fs.writeFileSync(image, 'before-image');
  const ticket = {
    id: 'ticket-1',
    assignments: [{ report: { state: 'ready', summary: 'ready', at: '2026-12-28T09:00:00.000Z' } }],
    execution: { name: 'ticket-1', directory: root, assignment: '' },
    channels: [{ source: 'wechat', thread: 'wechat:1', address: { owner: 'wechat-owner', messageId: '1' } }]
  };
  const sent = { texts: [], images: [] };
  const sendText = async text => { sent.texts.push(text); };
  const sendImage = async (data, options) => { sent.images.push({ data: data.toString(), options }); };
  const source = { tickets: { get: id => id === ticket.id ? ticket : undefined } };
  return { root, image, ticket, sent, sendText, sendImage, source };
}

test('attaches ready-ticket evidence images after the text and deduplicates the same ticket', async t => {
  const f = await senderFixture(t);
  const sender = createOutboundSender({ source: f.source, sendText: f.sendText, sendImage: f.sendImage });
  const message = { id: 'reply-1', kind: 'reply', ticketId: f.ticket.id, text: 'PR is ready', channel: {} };
  assert.equal(await sender({}, message), 'sent');
  assert.deepEqual(f.sent.texts, ['PR is ready']);
  assert.equal(f.sent.images.length, 1);
  assert.equal(f.sent.images[0].data, 'before-image');
  assert.deepEqual(f.sent.images[0].options, { filename: 'before.png', mimeType: 'image/png' });

  fs.writeFileSync(path.join(f.root, 'docs/evidence/ui-a/after.png'), 'after-image');
  await sender({}, { ...message, id: 'reply-2', text: 'PR is ready again' });
  assert.equal(f.sent.images.length, 2);
  assert.equal(f.sent.images[1].data, 'after-image');
  await sender({}, { ...message, id: 'reply-3', text: 'Nothing new' });
  assert.equal(f.sent.images.length, 2);
});

test('retry skips text already sent and images already delivered', async t => {
  const f = await senderFixture(t);
  let imageAttempts = 0;
  const sent = [];
  const sender = createOutboundSender({
    source: f.source,
    sendText: f.sendText,
    sendImage: async (data, options) => {
      imageAttempts += 1;
      if (imageAttempts === 1) throw new Error('temporary image failure');
      sent.push(data.toString());
    }
  });
  const message = { id: 'reply-retry', kind: 'reply', ticketId: f.ticket.id, text: 'PR is ready', channel: {} };
  await assert.rejects(() => sender({}, message), /temporary image failure/);
  assert.deepEqual(f.sent.texts, ['PR is ready']);
  assert.equal(imageAttempts, 1);
  await sender({}, message);
  assert.deepEqual(f.sent.texts, ['PR is ready']);
  assert.equal(imageAttempts, 2);
  assert.deepEqual(sent, ['before-image']);
});

test('does not attach images to acknowledgements, non-ready tickets or non-reply notices', async t => {
  const f = await senderFixture(t);
  const sender = createOutboundSender({ source: f.source, sendText: f.sendText, sendImage: f.sendImage });
  await sender({}, { id: 'ack', kind: 'acknowledgement', ticketId: f.ticket.id, text: 'On it', channel: {} });
  await sender({}, { id: 'notice', kind: 'notice', ticketId: f.ticket.id, text: 'PR merged', channel: {} });
  await sender({}, { id: 'no-ticket', kind: 'reply', text: 'General reply', channel: {} });
  f.ticket.assignments = [{ report: { state: 'progress' } }];
  await sender({}, { id: 'progress', kind: 'reply', ticketId: f.ticket.id, text: 'working', channel: {} });
  assert.equal(f.sent.images.length, 0);
  assert.deepEqual(f.sent.texts, ['On it', 'PR merged', 'General reply', 'working']);
});

test('sends evidence for merged tickets and survives evidence scan errors', async t => {
  const f = await senderFixture(t);
  f.ticket.assignments = [{ report: { state: 'waiting' } }];
  f.ticket.ended = { at: '2026-12-28T09:30:00.000Z', by: 'executor', outcome: 'merged' };
  const sender = createOutboundSender({ source: f.source, sendText: f.sendText, sendImage: f.sendImage });
  await sender({}, { id: 'merged', kind: 'reply', ticketId: f.ticket.id, text: 'PR merged', channel: {} });
  assert.equal(f.sent.images.length, 1);

  const warnings = [];
  const failing = createOutboundSender({
    source: f.source,
    sendText: f.sendText,
    sendImage: f.sendImage,
    collect: () => { throw new Error('scan failed'); },
    log: { warn: message => warnings.push(message) }
  });
  await failing({}, { id: 'scan-fail', kind: 'reply', ticketId: f.ticket.id, text: 'Still delivered', channel: {} });
  assert.deepEqual(warnings, ['[wechat] evidence scan failed: scan failed']);
  assert.equal(f.sent.texts.includes('Still delivered'), true);
});
