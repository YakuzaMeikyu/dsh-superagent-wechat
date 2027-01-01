# HTTP send-server

`send-server.mjs` 把本插件的微信发送能力暴露为轻量 HTTP 接口，供本机部署脚本、通知程序等调用。它与 Superagent 插件共用同一个数据目录与出站队列（默认 `<clawbotDir>/send-queue-http.json`），因此同样遵守连续发送窗口、入站重置与重试语义。

## 启动

先确保已经通过 Superagent 或扫码页完成登录（数据目录中存在 `account.json`），然后：

```bash
node send-server.mjs
```

或通过包脚本：

```bash
npm run send-server
```

| 环境变量 | 默认 | 说明 |
| --- | --- | --- |
| `DSH_WECHAT_CLAWBOT_DIR` | `~/.dsh/wechat-clawbot` | 账号、状态与默认 token/队列目录 |
| `DSH_WECHAT_SEND_HOST` / `DSH_WECHAT_SEND_PORT` | `0.0.0.0` / `19396` | 监听地址与端口 |
| `DSH_WECHAT_SEND_TOKEN` | 空 | 直接指定 Bearer token；优先生效 |
| `DSH_WECHAT_SEND_TOKEN_FILE` | `<clawbotDir>/send-token` | token 文件；不存在时自动生成 32 字节随机 hex 并以 `0600` 写入 |
| `DSH_WECHAT_QUEUE_FILE` | `<clawbotDir>/send-queue-http.json` | 该进程使用的队列文件 |
| `DSH_WECHAT_QUEUE_POLL_MS` / `PROBE_MS` / `RETRY_MS` | `5000` / `60000` / `5000` | 队列轮询、窗口探测与重试间隔 |
| `DSH_WECHAT_QUEUE_MERGE_LIMIT` | `3000` | 队列连续文本合并上限（字符） |

服务器在 `SIGTERM` / `SIGINT` 时优雅关闭，最多等待 3 秒。

## 接口

### `GET /health`

无需鉴权，返回：

```json
{ "ok": true, "linked": true, "queued": 0 }
```

- `linked`：数据目录中存在可用的 `account.json`。
- `queued`：出站队列中待发送项数量。

### `POST /send`

请求头必须带 `Authorization: Bearer <token>`；否则返回 `401 { "ok": false, "error": "unauthorized" }`。

请求体为 JSON 对象，至少包含 `text`、`images`、`files` 之一：

| 字段 | 约束 |
| --- | --- |
| `text` | 字符串，≤ 20000 字符；发送时按 ≤ 3000 字符分片并优先在换行处切分 |
| `images` | 数组，≤ 20 项；每项 `{ data, filename?, mimeType? }`，`data` 为合法标准 base64，单张解码后 ≤ 5 MB，合计 ≤ 16 MB |
| `files` | 数组，≤ 4 项；每项 `{ data, filename, mimeType? }`，`data` 为标准 base64，文件名取 basename 且 ≤ 255 字符，合计 ≤ 64 MB |

成功返回：

```json
{
  "ok": true,
  "texts": 1,
  "images": 0,
  "files": 0,
  "queued": 0,
  "results": {
    "texts": [{ "ret": 0 }],
    "images": [],
    "files": []
  }
}
```

因连续发送窗口被排队的项在对应结果中带 `"queued": true`，并在 `queued` 计数中体现；队列会在下一次入站消息或探测周期继续发送。发送异常返回 `502` 与已处理计数；请求体/参数错误返回 `400`；未知路径 `404`；其他方法 `405`。错误信息会脱敏 token 并截断到 400 字符。

## 安全建议

- 服务默认监听 `0.0.0.0` 且没有 TLS；建议设置 `DSH_WECHAT_SEND_HOST=127.0.0.1`，或放在受控反向代理之后。
- token 文件默认权限 `0600`；不要把 token 写入命令行历史、日志或仓库。
- 文件发送会原样上传任意本地提供的字节，请只允许受控程序调用 `/send` 并限制请求体大小。
- 不要通过公网直接暴露该端口；`/health` 无需鉴权但会暴露登录与队列状态。
