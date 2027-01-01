import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const reportDir = path.join(root, '.task', 'e2e');
const reportFile = path.join(reportDir, 'dsh-profile-dump.txt');
const PACKAGE_NAME = '@yakuzaryo/dsh-superagent-wechat';

function run(command, args, env) {
  return execFileSync(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 240000
  });
}

const home = mkdtempSync(path.join(os.tmpdir(), 'dsh-superagent-wechat-'));
const packDir = mkdtempSync(path.join(os.tmpdir(), 'dsh-superagent-wechat-pack-'));
const env = { DSH_HOME: home };
try {
  const pack = run('npm', ['pack', '--pack-destination', packDir, '--ignore-scripts'], env);
  const tarballName = pack.trim().split('\n').pop().trim();
  const tarball = path.join(packDir, tarballName);
  run('dsh', ['plugin', '--profile', 'wechat', 'add', `file:${tarball}`], env);
  const manifest = JSON.parse(readFileSync(path.join(home, 'profiles', 'wechat', 'package.json'), 'utf8'));
  const bundles = manifest?.dsh?.profile?.bundles ?? [];
  if (!bundles.includes(PACKAGE_NAME)) throw new Error(`The profile did not record the bundle: ${JSON.stringify(bundles)}`);
  const dump = run('dsh', ['--profile', 'wechat', '--dump-config'], env);
  for (const expected of [`# == ${PACKAGE_NAME}`, 'id: dsh-superagent-wechat', `name: '${PACKAGE_NAME}'`]) {
    if (!dump.includes(expected)) throw new Error(`The composed profile is missing: ${expected}`);
  }
  mkdirSync(reportDir, { recursive: true });
  writeFileSync(reportFile, dump);
  console.log(`dsh profile e2e passed: ${reportFile}`);
  console.log(`installed tarball: ${tarballName}`);
  console.log(dump.split('\n').filter((line) => line.includes('dsh-superagent-wechat')).join('\n'));
} finally {
  rmSync(home, { recursive: true, force: true });
  rmSync(packDir, { recursive: true, force: true });
}
