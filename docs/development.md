# 开发与验证

## 环境

- Node.js 24.22.3+ 或 26.13.1+（与 DSH 保持一致）；本仓库在 Node 26 上验证。
- npm；运行 DSH 集成脚本还需要 PATH 上有 `dsh` 与 `pnpm`。
- `npm run lint` / `npm run verify` 需要 `pfk`（project-framework-kit 0.4+）在 PATH。

```bash
npm ci
npm test
npm run lint
```

## 测试地图

- `test/inbound.test.mjs`：短信/语音文本提取、图片 AES 密钥解析与解密、CDN 重试、入站图片保存与 Trigger 文本、图片合并窗口、`processUpdates` 去重/游标/图片下载失败、线程上下文读取图片与模型图片能力校验。
- `test/commands.test.mjs`：`#SA list` 匹配、工单阶段映射、列表排序/截断/空列表、命令直接回复不创建 Trigger、普通消息仍走 AI 路径。
- `test/evidence.test.mjs`：工单 `docs/evidence` 图片收集（只取未跟踪/有改动图片、跳过已跟踪旧图、限制数量/大小/去重）、`ready`/`merged`/`completed` 判断、文本先发图片后发与重试/扫描失败处理。
- `test/outbound-queue.test.mjs`：10 条连续发送窗口、`ret=-2 prepare failed` 入队、入站游标重置后刷出、探测与重试、合并文本、永久错误拆分与丢弃、队列持久化与上限。
- `test/plugin.test.mjs`：插件名与 `inject`、SourceKind 契约、Policy/配置 Schema、`apply` 注册 SourceKind 与未配置部署时的 paused 健康上报。
- `test/send-server-queue.test.mjs`：真实子进程 `send-server.mjs` 配合本地伪造 iLink/CDN 服务，验证 Bearer 鉴权、窗口队列刷出、文件加密上传与发送。
- `test/package.test.mjs`：包名、`publishConfig`、`dsh.bundle` patch、`npm pack` 内容（只打包运行时文件，不打包测试/脚本/开发证据）、`package-lock.json` 版本一致性与 `.github/workflows/publish.yml` 的发布步骤。

测试只使用本地伪造的 iLink/CDN/HTTP 服务与临时目录，不读取真实微信账号数据，也不访问外网。

## 验证框架

本仓库用 project-framework-kit（`pfk`）管理验证清单：

```bash
npm run verify -- doctor
npm run verify -- run --feature wechat
npm run verify -- latest
```

`verify.config.json` 中的 `wechat` feature 依次执行：

1. `npm test`
2. `npm run lint`
3. `node scripts/e2e-dsh-plugin.mjs`：从 PATH 上的 `dsh` 解析真实 `@deepseek-ai/cordis`，挂载插件与伪造 orchestrator，断言注册 `wechat` SourceKind、Channel、线程图片上下文与 Policy Schema，并等待 paused 健康上报。
4. `node scripts/e2e-dsh.mjs`：用 `npm pack` 生成 tarball，在临时 `DSH_HOME` 里 `dsh plugin --profile wechat add file:<tarball>` 安装，再 `--dump-config` 确认 bundle 层被组合。

完成标准：manifest `verdict=pass`、`git_sha` 等于最终提交、工作区干净。manifests 位于 `.task/evidence/`（已忽略，不入库）。

## 代码结构

- `index.js`：插件入口。包含 QR 登录与扫码页、iLink API 封装（长轮询、发送、上传）、入站消息解析/图片解密/合并窗口、出站文本/图片/文件发送、连续发送队列装配、证据图片推送发送器、`#SA list` 命令、`wechat` SourceKind 定义与 `apply`/`watch` 生命周期。
- `outbound-queue.mjs`：可独立测试的持久化出站队列（窗口计数、游标重置、探测、合并、重试与永久失败分类）。
- `evidence.mjs`：工单 `docs/evidence` 图片收集与 `createOutboundSender`（文本先发、图片后发、按 SHA-256 去重、重试跳过已发送部分）。
- `send-server.mjs`：可选 HTTP 发送桥（`GET /health`、`POST /send`）；顶层代码在导入时启动服务器，只由 `test/send-server-queue.test.mjs` 以子进程方式测试。
- `cordis.patch.yml`：`dsh.bundle` patch，安装后插入 `dsh-superagent-wechat` 插件行。

## 数据隔离与安全边界

- 运行时数据只在 `DSH_WECHAT_CLAWBOT_DIR`（默认 `~/.dsh/wechat-clawbot`）；测试通过临时目录覆盖该变量。
- `account.json`、`state.json`、队列文件、`send-token` 均以 `0600` 写入并原子替换；token 不写日志，send-server 错误信息会脱敏 token。
- 扫码页没有鉴权；send-server 只用 Bearer token。默认监听 `0.0.0.0` 是历史行为，生产部署请改成回环地址或放在受控反向代理之后。
- 入站消息、图片与工单证据图片都是不可信数据；图片 key 必须来自当前 Trigger 文本，路径由固定目录 + 合法 key 拼接。

## 发布到 npm

- 包名为 `@yakuzaryo/dsh-superagent-wechat`；发布前保证 `package.json` 与 `package-lock.json` 版本一致，并更新 `test/package.test.mjs` 中固定的版本与 tarball 文件名。
- 发布流程在 `.github/workflows/publish.yml`：推送匹配 `package.json` 版本的 `v*` tag（或从 `main` 手动触发 `workflow_dispatch`）后，校验 tag 与版本一致，安装 pfk、pnpm 与 DSH CLI，运行 `npm ci` 与 `npm run verify -- run --feature wechat`，`npm view` 判断 registry 是否已有同版本，没有则执行 `npm publish --access public --provenance`，最后轮询 registry 版本并在全新 `DSH_HOME` 中用 `dsh plugin --profile wechat add @yakuzaryo/dsh-superagent-wechat@<version>` 验证安装与 bundle 组合。
- 认证方式为 `NPM_TOKEN` secret 或 npm Trusted Publishing（GitHub Actions，仓库 `YakuzaMeikyu/dsh-superagent-wechat`，workflow `publish.yml`）。

```bash
npm version patch --no-git-tag-version
git commit -am 'release: v0.1.1'
git tag v0.1.1
git push origin main v0.1.1
```

- 首次发布新包前需要先在 npm 完成账号登录与两步验证；发布首个版本后可在 npm 包设置里添加 Trusted Publisher，之后的 tag 由 workflow 直接发布。

## 状态机证据

功能更新后由独立 subagent 读取最终源码、测试与 diff，在 `state-machine-evidence/acceptance/<id>/acceptance.yaml` 绘制并运行：

```bash
npm run state-machine -- validate state-machine-evidence/acceptance/<id>/acceptance.yaml
npm run state-machine -- render state-machine-evidence/acceptance/<id>/acceptance.yaml
```

仓库只提交 `acceptance.yaml`、`evidence.json` 与 `README.md`；PNG/SVG/HTML 不提交，作为 PR 附件给人类审核。

## 边界与扩展点

- 新增入站行为时优先在 `index.js` 导出纯函数（如 `processUpdates`、`createInboundHold`、`triggerFromInboundEntry`）并用 `test/inbound.test.mjs` 覆盖；`processUpdates` 通过 `globalThis.fetch` 与临时数据目录隔离网络与磁盘。
- 新增出站行为时保持 `outbound-queue.mjs` 的错误分类与窗口语义，并同步 `test/outbound-queue.test.mjs` 与 `test/send-server-queue.test.mjs`。
- 真实账号上线前仍需在 `dsh-superagent` profile 实装一次并做低敏微信联调；CI 只跑伪造 iLink/CDN 与假 orchestrator。
- 不要把二维码内容、`account.json`、`state.json`、`contextTokens` 或聊天内容写入仓库、日志、证据或 PR。
