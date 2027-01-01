import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-command-test-'));
process.env.DSH_WECHAT_CLAWBOT_DIR = ROOT;

const {
  isSaListEntry,
  processUpdates,
  saListText,
  saTicketStage
} = await import('../index.js');

function resetState() {
  try { fs.rmSync(path.join(ROOT, 'state.json')); } catch {}
}

function textMessage(id, text) {
  return {
    message_id: id,
    message_type: 1,
    from_user_id: 'owner',
    context_token: 'context-token',
    create_time_ms: 1767000000000,
    item_list: [{ type: 1, text_item: { text } }]
  };
}

function ticket(id, title, assignments, extra = {}) {
  return {
    id,
    title,
    assignments,
    inputs: [],
    updatedAt: '2027-01-01T00:00:00.000Z',
    ...extra
  };
}

test('isSaListEntry only matches the bare #SA list command', () => {
  assert.equal(isSaListEntry({ text: '#SA list', images: [], failures: [] }), true);
  assert.equal(isSaListEntry({ text: '  #sa   LIST  ', images: [], failures: [] }), true);
  assert.equal(isSaListEntry({ text: '#SA list', images: [{ key: 'wx_1_0_png' }], failures: [] }), false);
  assert.equal(isSaListEntry({ text: '#SA list', images: [], failures: ['timeout'] }), false);
  assert.equal(isSaListEntry({ text: '#SA list extra', images: [], failures: [] }), false);
  assert.equal(isSaListEntry({ text: '#SA listing', images: [], failures: [] }), false);
  assert.equal(isSaListEntry({ text: '请看 #SA list', images: [], failures: [] }), false);
});

test('saTicketStage mirrors the host ticket stages', () => {
  assert.equal(saTicketStage(ticket('a', 'working', [{ state: 'running' }])), 'working');
  assert.equal(saTicketStage(ticket('a', 'queued', [])), 'queued');
  assert.equal(saTicketStage(ticket('a', 'queued', [{ state: 'pending' }])), 'queued');
  assert.equal(saTicketStage(ticket('a', 'idle', [{ state: 'ended' }])), 'idle');
  assert.equal(saTicketStage(ticket('a', 'waiting', [{ state: 'running', report: { state: 'waiting', at: '2027-01-01T00:00:00.000Z' } }])), 'idle');
  assert.equal(saTicketStage(ticket('a', 'review', [{ state: 'running', report: { state: 'ready', at: '2027-01-01T00:00:00.000Z' } }])), 'review');
  assert.equal(saTicketStage(ticket('a', 'answer', [{ state: 'running' }], { attention: { question: '继续吗' } })), 'answer');
  assert.equal(saTicketStage(ticket('a', 'delivery', [{ state: 'running' }], { delivery: { error: 'failed', at: '2027-01-01T00:00:00.000Z' } })), 'delivery');
  assert.equal(saTicketStage(ticket('a', 'blocked', [{ state: 'running', report: { state: 'blocked', at: '2027-01-01T00:00:01.000Z' } }])), 'blocked');
  assert.equal(saTicketStage(ticket('a', 'failed', [{ state: 'running', report: { state: 'failed', at: '2027-01-01T00:00:01.000Z' } }])), 'failed');
  assert.equal(saTicketStage(ticket('a', 'resumed', [{
    state: 'running',
    report: { state: 'blocked', at: '2027-01-01T00:00:01.000Z' }
  }], {
    inputs: [{ kind: 'trigger', human: true, at: '2027-01-01T00:00:02.000Z' }]
  })), 'working');
  assert.equal(saTicketStage(ticket('a', 'context', [{
    state: 'running',
    report: { state: 'blocked', at: '2027-01-01T00:00:01.000Z' }
  }], {
    inputs: [{ kind: 'trigger', human: true, context: true, at: '2027-01-01T00:00:02.000Z' }]
  })), 'blocked');
});

test('saListText reports open tickets ordered by stage with readable stages', () => {
  const text = saListText([
    ticket('a000000000000000000000000000000a', '等待回答的工单', [{ state: 'running' }], { attention: { question: '确认一下' } }),
    ticket('b000000000000000000000000000000b', '已结束的工单', [{ state: 'ended' }], { ended: { at: '2027-01-01T00:00:00.000Z', by: 'executor', outcome: 'completed' } }),
    ticket('c000000000000000000000000000000c', '正在执行的\n工单', [{ state: 'running' }]),
    ticket('d000000000000000000000000000000d', '排队中的工单', []),
    ticket('e000000000000000000000000000000e', '等待新触发的工单', [{ state: 'ended' }])
  ]);
  assert.equal(text, [
    '当前进行中的工单（4 个）：',
    '1. [执行中] 正在执行的 工单（c00000000000）',
    '2. [排队中] 排队中的工单（d00000000000）',
    '3. [待回答] 等待回答的工单（a00000000000）',
    '4. [等待新触发] 等待新触发的工单（e00000000000）'
  ].join('\n'));
});

test('saListText handles empty, long titles and the display limit', () => {
  assert.equal(saListText([]), '当前没有进行中的工单。');
  assert.equal(saListText([ticket('x', '已结束', [], { ended: { at: '2027-01-01T00:00:00.000Z', by: 'human', outcome: 'closed' } })]), '当前没有进行中的工单。');
  const longTitle = '很长的标题'.repeat(20);
  const truncated = saListText([ticket('x', longTitle, [{ state: 'running' }])]);
  assert.ok(truncated.includes(`1. [执行中] ${longTitle.slice(0, 59)}…（x）`));
  const many = Array.from({ length: 23 }, (_, index) => ticket(`id${index}`, `工单 ${index}`, [{ state: 'running' }]));
  const limited = saListText(many);
  assert.equal(limited.split('\n').length, 22);
  assert.ok(limited.includes('当前进行中的工单（23 个）：'));
  assert.ok(limited.endsWith('…还有 3 个工单，请在管理台查看完整列表。'));
});

test('processUpdates answers #SA list without creating a trigger', async () => {
  resetState();
  const received = [];
  const notices = [];
  const tickets = [
    ticket('f0000000000000000000000000000001', '查看进行中的工单', [{ state: 'running' }]),
    ticket('1234567890abcdef1234567890abcdef', '等待验收', [{ state: 'running', report: { state: 'ready', at: '2027-01-01T00:00:00.000Z' } }])
  ];
  const ctx = {
    receive: async (trigger) => { received.push(trigger); },
    notify: (message) => { notices.push(message); },
    tickets: { open: () => tickets }
  };
  await processUpdates(ctx, ctx, { ilinkUserId: 'owner' }, {
    get_updates_buf: 'cursor-command',
    msgs: [textMessage('7000000000000000020', '#SA list')]
  }, new AbortController().signal);

  assert.equal(received.length, 0);
  assert.equal(notices.length, 1);
  const notice = notices[0];
  assert.equal(notice.id, 'wechat-command-7000000000000000020');
  assert.equal(notice.kind, 'notice');
  assert.deepEqual(notice.channel, {
    source: 'wechat',
    thread: 'wechat:7000000000000000020',
    address: { owner: 'wechat-owner', messageId: '7000000000000000020' }
  });
  assert.match(notice.text, /^当前进行中的工单（2 个）：/);
  assert.match(notice.text, /\[执行中\] 查看进行中的工单（f00000000000）/);
  assert.match(notice.text, /\[待验收\] 等待验收（1234567890ab）/);

  const state = JSON.parse(fs.readFileSync(path.join(ROOT, 'state.json'), 'utf8'));
  assert.ok(state.seen.includes('7000000000000000020'));
});

test('processUpdates keeps ordinary and malformed command-like messages on the AI path', async () => {
  resetState();
  const received = [];
  const notices = [];
  const ctx = {
    receive: async (trigger) => { received.push(trigger); },
    notify: (message) => { notices.push(message); },
    tickets: { open: () => [] }
  };
  await processUpdates(ctx, ctx, { ilinkUserId: 'owner' }, {
    get_updates_buf: 'cursor-ai',
    msgs: [
      textMessage('7000000000000000021', '#SA list 额外的要求'),
      textMessage('7000000000000000022', '#SA listing'),
      textMessage('7000000000000000023', '#SA 修复这个问题')
    ]
  }, new AbortController().signal);
  assert.equal(received.length, 3);
  assert.equal(notices.length, 0);
  assert.deepEqual(received.map((trigger) => trigger.meta.messageId), ['7000000000000000021', '7000000000000000022', '7000000000000000023']);
});
