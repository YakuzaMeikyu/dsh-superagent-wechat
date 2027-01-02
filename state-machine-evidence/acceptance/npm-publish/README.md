# npm-publish 状态机验收

- 验收 id：`npm-publish`
- kind：`feature`
- 场景：WeChat 插件 `@yakuzaryo/dsh-superagent-wechat` 的 GitHub Actions npm 发布流程（`.github/workflows/publish.yml`）：push `main` / `v*` tag / `workflow_dispatch` 触发、tag 与 package 版本校验、安装 pfk/pnpm/DSH 与 `npm ci`、`npm run verify -- run --feature wechat` 验证门、registry 同版本跳过或 `npm publish --access public --provenance`、发布后轮询 `npm view`、全新 `DSH_HOME` 中安装 profile 并校验 bundles 与 `--dump-config`，以及各失败分支。
- 基线提交：`40f6b7f`（`origin/main`）
- 改动提交：`315d06f`、`d778d3e`（HEAD）
- 定义文件：`acceptance.yaml`
- 证据记录：`evidence.json`
- 生成命令：
  - `pfk state-machine validate state-machine-evidence/acceptance/npm-publish/acceptance.yaml`
  - `pfk state-machine render state-machine-evidence/acceptance/npm-publish/acceptance.yaml`

## 状态机图

| machine id | 状态数 | 迁移数 | SVG | PNG |
| --- | --- | --- | --- | --- |
| `npm-publish` | 14 | 14 | `npm-publish.svg` | `npm-publish.png` |

## 图与哈希（来自 evidence.json）

- 定义 `acceptance.yaml`：7230 bytes，sha256 `6f253d96e7d3f5b1cc475901e602c3a5b8a1e7b7dd0fcf89b6cb35bf1e12dd72`
- `npm-publish.svg`：24855 bytes，3362×1090，sha256 `32ec4da72f6e62f31b924653423baf0d15b3db33dd33b468323fc8bc276de6a7`
- `npm-publish.png`：615844 bytes，6724×2180，sha256 `46bfaf264b6dd927baa9465218122d9cfa668e9db702a76020d79dc5df20f2ad`

## 覆盖范围与边界

- 状态机由 subagent 直接读取最终 `.github/workflows/publish.yml`、`package.json`、`README.md`、`docs/development.md`、`test/package.test.mjs`、`scripts/e2e-dsh.mjs`、`scripts/e2e-dsh-plugin.mjs`、`cordis.patch.yml` 与 `git diff origin/main...HEAD` 后绘制，供人类审核；不代替人类审核结论。
- 触发入口（push `main`、`v*` tag、`workflow_dispatch`）、tag 版本校验、非 main 与非 tag 的 ref 拒绝、验证门、已发布同版本跳过、`npm publish --provenance`、30×10s `npm view` 轮询、全新 `DSH_HOME` profile 安装与 bundles/`--dump-config` 断言均按 workflow 实际命令展开；失败分支均以非零退出码终止 job。
- `#SA list` 命令由 `index.js` 的 `SA_LIST_COMMAND` 实现并由 `test/commands.test.mjs` 覆盖，随 npm 包一起发布，但不是发布流程的状态分支（见 notes）。
- `test/package.test.mjs` 对 `publish.yml` 的触发、tag 校验、verify、NPM_TOKEN、`npm view`、publish、`dsh plugin add` 与 `--dump-config` 做正则守卫；`scripts/e2e-dsh.mjs` 用本地 npm tarball 复现同样的 profile 安装与 dump-config 断言。
- 发布流程没有自动重试（除发布后 `npm view` 轮询最多 30 次）；`workflow_dispatch` 允许从 tag 触发但仍走 tag 版本校验。

## PR 附件链接

- PR #2：https://github.com/YakuzaMeikyu/dsh-superagent-wechat/pull/2
- `npm-publish.png`：https://github.com/user-attachments/assets/01e327f7-7999-470f-aedf-b30d9268367a
- `npm-publish.svg`：https://github.com/user-attachments/assets/c47128f4-05a1-4b52-9b65-e82455130301
