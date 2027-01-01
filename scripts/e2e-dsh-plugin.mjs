import { accessSync, constants, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-superagent-wechat-e2e-'));
process.env.DSH_WECHAT_CLAWBOT_DIR = dataDir;

function findExecutable(name) {
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
    }
  }
  throw new Error(`Cannot find ${name} on PATH`);
}

function packageRootOf(executable) {
  let current = path.dirname(realpathSync(executable));
  for (let depth = 0; depth < 8; depth += 1) {
    const manifest = path.join(current, 'package.json');
    try {
      const parsed = JSON.parse(readFileSync(manifest, 'utf8'));
      if (parsed.name === '@deepseek-ai/dsh') return current;
    } catch {
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new Error(`Cannot locate the @deepseek-ai/dsh package root from ${executable}`);
}

async function waitFor(check, label) {
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

const dshRoot = packageRootOf(findExecutable('dsh'));
const requireFromDsh = createRequire(path.join(dshRoot, 'package.json'));
const cordisModulePath = requireFromDsh.resolve('@deepseek-ai/cordis');
const { Context } = await import(pathToFileURL(cordisModulePath).href);
const plugin = await import(pathToFileURL(path.join(root, 'index.js')).href);

const lines = [];
const ctx = new Context();
const kinds = [];
const health = [];
const sourceContexts = [];
ctx.plugin({
  name: 'contract-orchestrator',
  apply(child) {
    child.provide('orchestrator', {
      sources: {
        register(kind) {
          kinds.push(kind);
          return () => {};
        }
      },
      context(kind) {
        const source = {
          ready: Promise.resolve(),
          configured: () => false,
          config: () => undefined,
          state: { get: () => undefined, set: () => {} },
          receive: async () => 'stored',
          notify: () => {},
          tickets: { open: () => [] },
          report: (entry, value) => health.push({ entry, ...value })
        };
        sourceContexts.push({ kind: kind.kind, source });
        return source;
      }
    });
  }
});
const pluginFiber = ctx.plugin({ name: plugin.name, inject: plugin.inject, apply: plugin.apply }, {});
await waitFor(() => kinds.length === 1, 'wechat SourceKind registration');
const kind = kinds[0];
if (kind.kind !== 'wechat') throw new Error(`Unexpected SourceKind: ${kind.kind}`);
if (typeof kind.channel?.send !== 'function') throw new Error('The SourceKind has no Channel send function');
if (typeof kind.threadContext?.image !== 'function') throw new Error('The SourceKind has no image thread context');
if (kind.schema.parse({}).pollSeconds !== 5) throw new Error('The default pollSeconds does not match the contract');
if (typeof kind.policy?.schema?.parse !== 'function') throw new Error('The SourceKind has no policy schema');
const policy = kind.policy.schema.parse({ allowed: [{ id: 'wechat-owner' }] });
if (policy.allowed[0].id !== 'wechat-owner') throw new Error('The policy schema did not keep the allowed sender');
if (sourceContexts[0]?.kind !== 'wechat') throw new Error('The orchestrator context was not created for wechat');
await waitFor(() => health.some((item) => item.entry === 'wechat' && item.state === 'paused'), 'watcher health report');
lines.push(`plugin: ${plugin.name} (${plugin.inject.join(',')})`);
lines.push('source-kind: wechat');
lines.push('channel: send available');
lines.push('thread-context: image available');
lines.push('policy-schema: allowed accepted');
lines.push('health: paused reported before deployment check');
await pluginFiber.dispose();
if (kinds[0].kind !== 'wechat') throw new Error('The registered SourceKind changed during dispose');
mkdirSync(path.join(root, '.task', 'e2e'), { recursive: true });
writeFileSync(path.join(root, '.task', 'e2e', 'dsh-plugin.txt'), `${lines.join('\n')}\n`);
console.log(`dsh plugin contract passed (${dshRoot}): ${lines.join(', ')}`);
rmSync(dataDir, { recursive: true, force: true });
