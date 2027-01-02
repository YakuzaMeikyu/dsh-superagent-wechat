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

test('publish workflow checks the tag, verifies the plugin, publishes with provenance and validates the registry package', async () => {
  const manifest = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
  const lock = JSON.parse(await readFile(path.join(root, 'package-lock.json'), 'utf8'));
  assert.equal(lock.name, manifest.name);
  assert.equal(lock.version, manifest.version);
  assert.equal(lock.packages[''].name, manifest.name);
  assert.equal(lock.packages[''].version, manifest.version);
  const workflow = await readFile(path.join(root, '.github/workflows/publish.yml'), 'utf8');
  assert.match(workflow, /tags:\s*\n\s*-\s*'v\*'/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /test "v\$version" = "\$GITHUB_REF_NAME"/);
  assert.match(workflow, /npm run verify -- run --feature wechat/);
  assert.match(workflow, /secrets\.NPM_TOKEN/);
  assert.match(workflow, /npm view "\$spec" version/);
  assert.match(workflow, /npm publish --access public --provenance/);
  assert.match(workflow, /dsh plugin --profile wechat add "\$spec"/);
  assert.match(workflow, /--dump-config/);
  const readme = await readFile(path.join(root, 'README.md'), 'utf8');
  assert.match(readme, /dsh plugin --profile superagent add @yakuzaryo\/dsh-superagent-wechat@/);
  assert.doesNotMatch(readme, /尚未发布到 npm registry/);
});
