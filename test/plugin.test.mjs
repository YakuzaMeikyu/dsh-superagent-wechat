import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-plugin-test-'));
process.env.DSH_WECHAT_CLAWBOT_DIR = ROOT;

const plugin = await import('../index.js');
const { apply, inject, name, wechatKind } = plugin;

test.after(() => {
  fs.rmSync(ROOT, { recursive: true, force: true });
});

test('plugin exports the wechat SourceKind contract and superagent injection', () => {
  assert.equal(name, 'dsh-superagent-wechat');
  assert.deepEqual(inject, ['orchestrator']);
  assert.equal(wechatKind.kind, 'wechat');
  assert.deepEqual(wechatKind.health, ['wechat']);
  assert.equal(wechatKind.schema.parse({}).pollSeconds, 5);
  assert.equal(wechatKind.schema.safeParse({ pollSeconds: 1 }).success, false);
  assert.deepEqual(wechatKind.policy.schema.parse({}), { allowed: [] });
  assert.deepEqual(wechatKind.policy.schema.parse({ allowed: [{ id: 'wechat-owner' }] }), { allowed: [{ id: 'wechat-owner' }] });
  assert.equal(wechatKind.policy.schema.safeParse({ allowed: [{ id: 'bad id' }] }).success, false);
  assert.deepEqual(wechatKind.find('wechat-message-123'), { threads: ['123'], terms: [] });
  assert.deepEqual(wechatKind.find('微信 456'), { threads: ['456'], terms: [] });
  assert.deepEqual(wechatKind.find('nothing'), { threads: [], terms: [] });
  assert.equal(wechatKind.channel.allowed(), true);
  assert.deepEqual(wechatKind.channel.link(), { url: '', label: { zh: '微信', en: 'WeChat' } });
  assert.deepEqual(wechatKind.scope(), { listened: true, observed: false });
  assert.equal(typeof wechatKind.channel.send, 'function');
  assert.equal(typeof wechatKind.threadContext.read, 'function');
  assert.equal(typeof wechatKind.threadContext.image, 'function');
});

test('apply registers the source kind and reports paused when the deployment is not configured', async () => {
  const registered = [];
  const reports = [];
  const cleanups = [];
  const contexts = [];
  const ctx = {
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') cleanups.push(cleanup);
      return () => {};
    },
    orchestrator: {
      sources: {
        register(kind) {
          registered.push(kind);
          return () => {};
        }
      },
      context(kind) {
        const source = {
          ready: Promise.resolve(),
          configured: () => false,
          report: (entry, value) => reports.push({ entry, ...value })
        };
        contexts.push({ kind, source });
        return source;
      }
    }
  };
  apply(ctx);
  assert.equal(registered.length, 1);
  assert.equal(registered[0].kind, 'wechat');
  assert.equal(contexts.length, 1);
  assert.equal(contexts[0].kind.kind, 'wechat');
  const deadline = Date.now() + 1000;
  while (!reports.some((item) => item.entry === 'wechat') && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(reports[0].entry, 'wechat');
  assert.equal(reports[0].state, 'paused');
  assert.match(reports[0].detail, /deployment check/);
  for (const cleanup of cleanups.reverse()) await cleanup();
});
