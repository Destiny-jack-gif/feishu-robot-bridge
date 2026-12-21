import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import * as Lark from '@larksuiteoapi/node-sdk';
import { createBridge } from './bridge.mjs';
import { checkCodex, runCodex } from './codex.mjs';
import { downloadFeishuImages } from './feishu-image.mjs';
import { createOrcaRunner, isOrcaSession } from './orca.mjs';
import { buildCardReplies, buildReceipt } from './reply-format.mjs';
import { prependSystemPrompt } from './system-prompt.mjs';

const CONNECT_TIMEOUT_MS = 30_000;
const MESSAGE_API_TIMEOUT_MS = 10_000;
// 同一会话的飞书回复上限是 5 QPS。
const CARD_INTERVAL_MS = 250;
const RECEIPT_TEXT = '收到，正在处理中～';

function loadConfig() {
  const appId = process.env.FEISHU_APP_ID?.trim();
  const appSecret = process.env.FEISHU_APP_SECRET?.trim();
  if (!appId || !appSecret) throw new Error('请在 .env 中填写 FEISHU_APP_ID 和 FEISHU_APP_SECRET。');

  const timeoutSeconds = Number(process.env.CODEX_TIMEOUT_SECONDS || 300);
  if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > 3_600) {
    throw new Error('CODEX_TIMEOUT_SECONDS 必须是 1 到 3600 之间的整数。');
  }

  const backend = process.env.CODEX_BACKEND || 'cli';
  if (backend !== 'cli' && backend !== 'orca') throw new Error('CODEX_BACKEND 必须是 cli 或 orca。');
  const binary = backend === 'orca' ? process.env.ORCA_BIN || 'orca' : process.env.CODEX_BIN || 'codex';
  if (backend === 'cli') checkCodex(binary);

  const dataDirectory = join(import.meta.dirname, '.data');
  mkdirSync(dataDirectory, { recursive: true });
  const defaultWorkspace = join(dataDirectory, 'workspace');
  if (!process.env.CODEX_WORKDIR) mkdirSync(defaultWorkspace, { recursive: true });
  const workingDirectory = realpathSync(resolve(process.env.CODEX_WORKDIR || defaultWorkspace));
  if (!statSync(workingDirectory).isDirectory()) throw new Error('CODEX_WORKDIR 必须是目录。');
  const key = createHash('sha256').update(JSON.stringify([appId, workingDirectory])).digest('hex');

  const allowed = (process.env.FEISHU_ALLOWED_OPEN_IDS || '').split(',').map((id) => id.trim()).filter(Boolean);
  return {
    appId,
    appSecret,
    backend,
    binary,
    workingDirectory,
    systemPromptFile: process.env.CODEX_SYSTEM_PROMPT_FILE?.trim(),
    timeoutMs: timeoutSeconds * 1_000,
    statePath: join(dataDirectory, `${key}.sqlite`),
    allowedOpenIds: new Set(allowed),
  };
}

async function main() {
  process.umask(0o077);
  const config = loadConfig();
  const { binary, workingDirectory, timeoutMs } = config;
  const agentOptions = { binary, workingDirectory, timeoutMs };
  const runAgent = config.backend === 'orca'
    ? await createOrcaRunner(agentOptions)
    : ({ prompt, threadId, imagePaths, signal }) => runCodex({
        ...agentOptions, prompt, threadId: isOrcaSession(threadId) ? undefined : threadId, imagePaths, signal,
      });
  const baseConfig = {
    appId: config.appId,
    appSecret: config.appSecret,
    domain: Lark.Domain.Feishu,
    loggerLevel: Lark.LoggerLevel.fatal,
  };
  Lark.defaultHttpInstance.defaults.timeout = MESSAGE_API_TIMEOUT_MS;
  const client = new Lark.Client(baseConfig);
  const botInfo = await client.request({ method: 'GET', url: '/open-apis/bot/v3/info', timeout: CONNECT_TIMEOUT_MS })
    .catch(() => null);
  const botOpenId = botInfo?.code === 0 ? botInfo.bot?.open_id : undefined;
  if (!botOpenId) console.warn('未能取得机器人 open_id，群消息暂不可用。');
  async function sendMessageReply(messageId, data) {
    let result;
    try {
      result = await client.im.v1.message.reply({
        path: { message_id: messageId },
        data,
      });
    } catch (error) {
      throw new Error(`消息 API 请求失败（${error.code ?? error.response?.status ?? 'unknown'}）`);
    }
    if (result.code !== 0) throw new Error(`飞书错误码 ${result.code}`);
  }

  const bridge = createBridge({
    statePath: config.statePath,
    allowedOpenIds: config.allowedOpenIds,
    botOpenId,
    async runCodex(message) {
      // 重启后恢复已投递的 Orca 轮次时，只等待该轮结果。
      if (config.backend === 'orca' && message.requestId) return runAgent(message);
      const prompt = await prependSystemPrompt(message.prompt, config.systemPromptFile);
      if (!message.images.length) return runAgent({ ...message, prompt });
      const key = createHash('sha256').update(message.messageId).digest('hex');
      const directory = join(dirname(config.statePath), 'images', key);
      const imagePaths = await downloadFeishuImages(client, message.images, directory, message.signal);
      return runAgent({ ...message, prompt, imagePaths });
    },
    sendReceipt: (messageId, senderOpenId) => sendMessageReply(messageId, buildReceipt(messageId, RECEIPT_TEXT, senderOpenId)),
    async sendReply(messageId, reply, senderOpenId, { nextPart, rememberPart, signal }) {
      const cards = buildCardReplies(messageId, reply, senderOpenId);
      for (let part = nextPart; part < cards.length; part += 1) {
        if (part > nextPart) await delay(CARD_INTERVAL_MS, undefined, { signal });
        signal.throwIfAborted();
        await sendMessageReply(messageId, cards[part]);
        rememberPart(part + 1);
      }
    },
    log: console,
    onFatal(error) {
      console.error(`消息处理已停止。${error.message}`);
      // 在工作循环退出后关闭 SQLite。
      setImmediate(() => void shutdown(1));
    },
  });

  const eventDispatcher = new Lark.EventDispatcher({
    loggerLevel: Lark.LoggerLevel.fatal,
  }).register({
    'im.message.receive_v1': async (event) => bridge.receive(event),
  });

  const wsClient = new Lark.WSClient({
    ...baseConfig,
    onReady() {
      clearTimeout(connectTimer);
      console.info(botOpenId ? '已连接飞书，等待私聊和群 @ 消息。' : '已连接飞书，等待私聊消息。');
      bridge.start();
    },
    onReconnecting: () => console.warn('飞书连接断开，正在重连。'),
    onReconnected: () => console.info('飞书连接已恢复。'),
    onError: () => connectionFailed(),
  });

  let stopping = false;
  const connectTimer = setTimeout(connectionFailed, CONNECT_TIMEOUT_MS);

  async function shutdown(exitCode) {
    if (stopping) return;
    stopping = true;
    clearTimeout(connectTimer);
    wsClient.close({ force: true });
    await bridge.close();
    process.exitCode = exitCode;
  }

  function connectionFailed() {
    if (stopping) return;
    console.error('无法建立飞书长连接。请检查 App ID、App Secret、网络及应用事件订阅设置。');
    void shutdown(1);
  }

  process.once('SIGINT', () => void shutdown(0));
  process.once('SIGTERM', () => void shutdown(0));
  console.info(`Codex 后端 ${config.backend}，工作目录 ${config.workingDirectory}`);
  void wsClient.start({ eventDispatcher }).catch(connectionFailed);
}

main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
