# wechat 状态机验收

- 验收 id：`wechat`
- kind：`feature`
- 场景：dsh-superagent 的 `wechat` SourceKind 与 Channel（WeChat ClawBot）：watch 部署检查与 QR 扫码登录桥接、长轮询入站（文本/语音文本/加密图片、纯图片合并窗口、`#SA list` 命令）、出站队列（连续发送窗口、入队、文本合并、重试、持久化）与证据发送器（reply 就绪时按 SHA-256 去重推送 `docs/evidence` 图片）。
- 基线提交：`235f4db`
- 改动提交：`9308c53`、`434b2a3`、`1b63072`
- 定义文件：`acceptance.yaml`
- 证据记录：`evidence.json`

## 状态机图

| machine id | 说明 | SVG | PNG |
| --- | --- | --- | --- |
| `login-watch` | `watch` / `runBridge` / `loginWithQr`：部署未配置时 paused 返回；未链接时获取二维码、等待扫码与配对数字、过期或刷新重取、确认后 0600 保存账号并 notifystart；已链接时 45 秒长轮询并在每轮上报 ready；`errcode=-14` 清账号重扫；瞬时错误退避、连续失败上报 error；abort 时 flush 并在未中止时 notifystop。 | `login-watch.svg` | `login-watch.png` |
| `inbound` | `processUpdates` / `deliverInboundEntry` / `createInboundHold`：每轮响应推进游标并过滤重复与错误发送者；图片经 CDN 下载与 AES-128-ECB 解密后 0600 保存，逐张记录失败；纯图片在合并窗口等待文本或超时刷出；`#SA list` 走 `ctx.notify` 不建 Trigger，其余经 `ctx.receive` 投递；最终持久化游标与 seen。 | `inbound.svg` | `inbound.png` |
| `outbound-evidence` | `createOutboundQueue` 与 `createOutboundSender`：连续发送窗口内即时发送，`ret=-2 prepare failed` 或超限入队；入站游标或定时探测重置窗口；队列按连续文本合并、永久错误拆分或丢弃、瞬时错误重试并持久化；证据发送器先发文本，再在 reply 就绪且目录存在时扫描并去重推送图片。 | `outbound-evidence.svg` | `outbound-evidence.png` |

## 图与哈希（来自 evidence.json）

- 定义 `acceptance.yaml`：29982 bytes，sha256 `af95fe932f65b712de723e5b21e09157bdceae9126b9da320c90711e9f2f27f4`
- `login-watch.svg`：36685 bytes，2884×2092，sha256 `a76d1a948d37115dc47c3463ad2e63cadc16c01cfdd0fd93b8dd66aa7dcc1a2d`
- `login-watch.png`：1120546 bytes，5768×4184，sha256 `e4190f79097626ecc692942788068dafa9413e8b19dc7f10bd315055ef585546`
- `inbound.svg`：28654 bytes，3726×1152，sha256 `9df7726d5eaaf9369aaa309a1bfb0987d52b5fd0453223f0fca617033c7c1da8`
- `inbound.png`：715859 bytes，7452×2304，sha256 `a238b0e0e070aed1054208b798260e1504222d773085b1194f3aaf9f6aa9ffc0`
- `outbound-evidence.svg`：39134 bytes，2401×2068，sha256 `afc70c28886fb7f89387b20e96502415b7f906a34db684f3b6f1a748247f8b6b`
- `outbound-evidence.png`：1072539 bytes，4802×4136，sha256 `9d71763a1127df1ddb40659507500e1774144df8e6bb3bcc6c679997a547e5c6`

## 覆盖边界

- 状态机由 subagent 直接读取最终源码（`index.js`、`outbound-queue.mjs`、`evidence.mjs`、`send-server.mjs`）与 `test/` 后绘制，供人类审核；不代替人类审核结论。
- `send-server.mjs` 的 HTTP 鉴权、请求校验与路由分支未单独展开成图：其 `/send` 逐项调用 `sendWechatText` / `sendWechatImage` / `sendWechatFile`，只把返回的 queued 计数写入响应，见 `outbound-evidence` 的 notes。
- 异步定时（合并 hold 超时、队列 poll/probe/retry）以状态迁移近似，未逐毫秒展开。
- 渲染时 `~/.cache/pfk/fonts/0.4.0/` 曾用本地 `project-framework-kit/assets/fonts` 中 SHA-256 一致的字体缓存补齐；换机重跑需可访问字体下载源或设置 `PFK_FONT_DIR`。

## PR 附件链接

- PR #1（初版）：https://github.com/YakuzaMeikyu/dsh-superagent-wechat/pull/1
- `login-watch.png`：https://github.com/user-attachments/assets/c2aed4b1-4d6f-4109-8bba-b743fee2eea8
- `login-watch.svg`：https://github.com/user-attachments/assets/80f7c8b8-2071-4b8a-b9cc-3d1b32df80d2
- `inbound.png`：https://github.com/user-attachments/assets/09e722e1-861e-4a9d-9576-a35fe5439bc1
- `inbound.svg`：https://github.com/user-attachments/assets/a41fdfca-cfc1-4606-8112-e5cffeef2eda
- `outbound-evidence.png`：https://github.com/user-attachments/assets/efe36fdc-b1bb-4a66-9089-abd5b94d5684
- `outbound-evidence.svg`：https://github.com/user-attachments/assets/d90eff8c-43e3-44a4-a98f-a79fe9b340c8
