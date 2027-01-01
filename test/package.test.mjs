import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('package manifest and cordis patch describe a publishable DSH bundle', async () => {
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.name, '@yakuzaryo/dsh-superagent-wechat');
  assert.equal(manifest.version, '0.1.0');
  assert.equal(Object.hasOwn(manifest, 'private'), false);
  assert.equal(manifest.publishConfig.access, 'public');
  assert.equal(manifest.publishConfig.registry, 'https://registry.npmjs.org');
  assert.equal(manifest.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(manifest.main, 'index.js');
  assert.equal(manifest.exports['.'], './index.js');
  assert.equal(manifest.license, 'MIT');
  assert.match(manifest.repository.url, /github\.com\/YakuzaMeikyu\/dsh-superagent-wechat/);
  assert.ok(manifest.files.includes('index.js'));
  assert.ok(manifest.files.includes('evidence.mjs'));
  assert.ok(manifest.files.includes('outbound-queue.mjs'));
  assert.ok(manifest.files.includes('send-server.mjs'));
  assert.ok(manifest.files.includes('docs'));
  assert.ok(manifest.files.includes('cordis.patch.yml'));
  assert.ok(manifest.files.includes('README.md'));
  assert.ok(manifest.files.includes('LICENSE'));
  assert.match(manifest.engines.dsh, />=0\.3\.0-rc\.4/);
  assert.equal(manifest.dependencies.qrcode, '1.5.4');
  assert.equal(manifest.dependencies.zod, '4.4.3');
  const patch = await readFile(path.join(root, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id: dsh-superagent-wechat/);
  assert.match(patch, /name: '@yakuzaryo\/dsh-superagent-wechat'/);
});

test('npm pack contains the runtime bundle and excludes repository development files', async () => {
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const output = execFileSync('npm', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const packed = JSON.parse(output)[0];
  assert.equal(packed.name, manifest.name);
  assert.equal(packed.version, manifest.version);
  assert.equal(packed.filename, 'yakuzaryo-dsh-superagent-wechat-0.1.0.tgz');
  const files = new Set(packed.files.map((file) => file.path));
  for (const required of [
    'package.json',
    'index.js',
    'evidence.mjs',
    'outbound-queue.mjs',
    'send-server.mjs',
    'cordis.patch.yml',
    'docs/development.md',
    'docs/superagent.md',
    'docs/send-server.md',
    'README.md',
    'LICENSE'
  ]) {
    assert.ok(files.has(required), '缺少打包文件: ' + required);
  }
  for (const prefix of ['test/', 'scripts/', '.github/', '.task/', '.agents/', 'node_modules/', 'state-machine-evidence/']) {
    assert.equal([...files].some((file) => file.startsWith(prefix)), false, '不应打包开发目录: ' + prefix);
  }
});
