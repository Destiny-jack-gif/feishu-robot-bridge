# 飞书 Codex 桥接

独立 Node.js 服务。通过飞书 WebSocket 接收私聊和群里 `@` 本机器人的文字及图片，先 `@` 发送人回复短文本「收到，正在处理中～」，再将 Codex 的结果以 Markdown 卡片回复到原消息并 `@` 发送人。每个私聊或群分别续聊。

长回复会按 Markdown 块拆开，表格超限时沿用表头分批发送，长代码块保留语言和围栏。每张卡片单独记录发送进度，首张卡片提及发送人。

## 启动

需要 Node.js 24.4 或更新版本，以及当前启动用户可用的 `codex` CLI。

1. 在本机 `.env` 填入 `FEISHU_APP_ID` 与 `FEISHU_APP_SECRET`。凭证也可以由启动进程的环境变量提供。
2. 飞书应用须配置长连接、订阅 `im.message.receive_v1`，有 `im:message.p2p_msg:readonly` 与 `im:message:send_as_bot` 权限，并将使用者纳入应用可用范围。群聊需要 `im:message.group_at_msg:readonly` 权限并把机器人加入群。可用 `FEISHU_ALLOWED_OPEN_IDS` 限制可向本机 Codex 提问的飞书用户。
3. 停止同一应用的回声示例或 `lark-cli` 监听，然后在本目录运行以下命令。看到「已连接飞书」后，私聊机器人发送一条文本。

```bash
npm ci
npm start
```

默认在 `.data/workspace` 执行 Codex。需要读取某个项目时，设置 `CODEX_WORKDIR` 为该项目目录。若启动环境找不到 `codex`，设置 `CODEX_BIN` 为 CLI 的绝对路径。`CODEX_TIMEOUT_SECONDS` 默认 300 秒。

## 系统提示词

在 `system-prompt.md` 中填写提示词，支持多行 Markdown。飞书首轮和续聊都会在转发前读取文件，并将提示词作为独立段落放在消息正文前。文件内容改动从下一轮生效，空文件表示关闭。

可通过 `CODEX_SYSTEM_PROMPT_FILE` 指定其他文件，支持绝对路径和相对于桥接服务目录的路径。调整路径后重启服务。Orca 的发送接口接收文本，提示词随本轮聊天文本一同提交。

## 图片消息

私聊可直接发图片。群聊可以在同一条富文本消息里 `@` 机器人并添加图片和问题。只发图片时，Codex 会简要描述图片内容。

图片从原消息下载到本机 `.data/images`，Orca 在原会话里使用 `view_image` 打开本地图片。飞书下载接口需要 `im:message:readonly`、`im:message.history:readonly` 或 `im:message` 中的任一应用权限，权限变更随应用版本发布后生效。

## Orca 会话

设置 `CODEX_BACKEND=orca` 并重启服务。Orca 需要在本机运行。桥接在对应工作区中为每个飞书私聊或群创建一个 Codex 聊天，之后用同一个 Orca 会话续聊。已有 CLI 对话保存在 Codex 的会话记录里，切换后从 Orca 新会话开始。

新聊天沿用 Orca 的 Codex 权限设置。使用 Ask 模式时，会话以只读沙箱运行，需要提权时由用户批准。

SQLite 保存在 `.data`，按飞书应用和 Codex 工作目录隔离会话。服务将待处理的消息和待发送的回复暂存在库中。已经处理的消息保留 ID 用于去重。飞书回复请求使用固定幂等键。

## 验证

`npm test` 验证消息过滤、按会话续聊以及重启后发送已生成的回复。测试不需要飞书应用凭证。

参考 [飞书官方回声机器人示例](https://github.com/larksuite/lark-samples/tree/main/echo_bot/nodejs) 和 [回复消息接口](https://open.feishu.cn/document/server-docs/im-v1/message/reply)。
