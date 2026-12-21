import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const SESSION_PREFIX = 'orca_session_id:';
const COMMAND_TIMEOUT_MS = 20_000;
const WAIT_SLICE_SECONDS = 30;

export function isOrcaSession(id) {
  return typeof id === 'string' && id.startsWith(SESSION_PREFIX);
}

/**
 * 找到本次飞书消息之后、下一条用户消息之前的最后一条助手回复。
 */
export function replyForMessage(entries, marker) {
  const start = entries.findLastIndex((entry) => entry.role === 'user' && entry.text?.endsWith(marker));
  if (start < 0) return undefined;
  let reply;
  for (const entry of entries.slice(start + 1)) {
    if (entry.role === 'user') break;
    if (entry.kind === 'message' && entry.role === 'assistant' && entry.text?.trim()) reply = entry.text;
  }
  return reply;
}

/**
 * 使用本机 Orca 的结构化 Codex 聊天，按 requestId 等待本轮结束。
 */
export async function createOrcaRunner({ binary, workingDirectory, timeoutMs }) {
  const env = { ...process.env };
  delete env.FEISHU_APP_ID;
  delete env.FEISHU_APP_SECRET;
  const workspace = `path:${workingDirectory}`;

  async function call(args, options = {}) {
    const { signal, timeout = COMMAND_TIMEOUT_MS, acceptError = false } = options;
    let stdout;
    try {
      ({ stdout } = await execFileAsync(binary, [...args, '--environment', 'local', '--json'], {
        cwd: workingDirectory, env, timeout, signal, maxBuffer: 8 * 1024 * 1024,
      }));
    } catch (error) {
      if (signal?.aborted) throw error;
      if (!error.stdout) throw new Error(`Orca ${args.slice(0, 2).join(' ')} 调用失败（${error.code ?? error.signal ?? 'unknown'}）。`);
      stdout = error.stdout;
    }

    let response;
    try {
      response = JSON.parse(stdout);
    } catch {
      throw new Error(`Orca ${args.slice(0, 2).join(' ')} 未返回有效的 JSON。`);
    }
    if (!response.ok && !acceptError) {
      throw new Error(`Orca ${args.slice(0, 2).join(' ')} 失败（${response.error?.code ?? 'unknown'}）。`);
    }
    return response;
  }

  const worktree = await call(['worktree', 'show', '--worktree', workspace], { acceptError: true });
  if (worktree.error?.code === 'selector_not_found') {
    await call(['repo', 'add', '--kind', 'folder', '--path', workingDirectory]);
  } else if (!worktree.ok) {
    throw new Error(`无法连接 Orca 工作区（${worktree.error?.code ?? 'unknown'}）。`);
  }

  return async function runOrca({ prompt, imagePaths = [], threadId, messageId, requestId, rememberSession, rememberRequest, signal }) {
    signal.throwIfAborted();
    if (!isOrcaSession(threadId)) {
      const { result } = await call(['agent', 'launch', '--agent', 'codex', '--surface', 'chat', '--worktree', workspace]);
      if (result?.outcome?.kind !== 'structured' || !result.outcome.sessionId) {
        throw new Error('Orca 未创建结构化 Codex 聊天。');
      }
      threadId = `${SESSION_PREFIX}${result.outcome.sessionId}`;
      rememberSession(threadId);
    }

    const marker = `<!-- feishu-message: ${messageId} -->`;
    if (!requestId) {
      signal.throwIfAborted();
      const imageContext = imagePaths.length
        ? `\n\n飞书图片附件（请使用 view_image 工具打开本地图片后再回答）：\n${imagePaths.map((path) => `- ${JSON.stringify(path)}`).join('\n')}`
        : '';
      const { result } = await call(['agent', 'send', '--id', threadId, '--text', `${prompt}${imageContext}\n\n${marker}`]);
      requestId = result?.receipt?.requestId;
      if (result?.status !== 'accepted' || !requestId) throw new Error('Orca 未确认接收消息。');
      rememberRequest(requestId);
    }

    const deadline = Date.now() + timeoutMs;
    let turn;
    do {
      const seconds = Math.min(WAIT_SLICE_SECONDS, Math.ceil((deadline - Date.now()) / 1_000));
      if (seconds <= 0) throw new Error(`Orca 在 ${timeoutMs / 1_000} 秒内未完成本轮。`);
      const response = await call(['agent', 'wait', requestId, '--timeout', String(seconds)], {
        acceptError: true, signal, timeout: (seconds + 10) * 1_000,
      });
      turn = response.result;
      if (!turn) throw new Error(`Orca 未返回发送回执（${response.error?.code ?? 'unknown'}）。`);
    } while (turn.status === 'timed_out');

    if (turn.status !== 'done' || turn.outcome !== 'success' || turn.turn !== 'own') {
      throw new Error(`Orca 未独立完成本轮（${turn.status}/${turn.outcome ?? turn.turn ?? 'unknown'}）。`);
    }
    const { result } = await call(['agent', 'read', threadId, '--limit', '100'], { signal });
    const reply = replyForMessage(result?.entries ?? [], marker);
    if (!reply) throw new Error('Orca 未返回本条飞书消息对应的助手回复。');
    return { threadId, reply };
  };
}
