import { execFile, execFileSync } from 'node:child_process';
import { mkdtempDisposable, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const MAX_EVENT_BYTES = 8 * 1024 * 1024;

function codexEnvironment() {
  const env = { ...process.env };
  delete env.FEISHU_APP_ID;
  delete env.FEISHU_APP_SECRET;
  return env;
}

/**
 * 检查当前启动用户能否执行配置的 Codex 二进制。
 */
export function checkCodex(binary) {
  try {
    execFileSync(binary, ['--version'], { env: codexEnvironment(), stdio: 'ignore', timeout: 5_000 });
  } catch {
    throw new Error('启动环境无法运行 Codex CLI。请检查 PATH 或配置 CODEX_BIN 的绝对路径。');
  }
}

/**
 * 用独立进程执行一轮 Codex，返回本轮最终回复和可恢复的线程 ID。
 */
export async function runCodex({ binary, workingDirectory, timeoutMs, signal, prompt, threadId, imagePaths = [] }) {
  const temporary = await mkdtempDisposable(join(tmpdir(), 'feishu-codex-'));
  try {
    signal?.throwIfAborted();
    const replyPath = join(temporary.path, 'reply.txt');
    const commonArgs = [
      '-c', 'approval_policy="never"',
      '--skip-git-repo-check',
      '--json',
      '--output-last-message', replyPath,
      ...imagePaths.flatMap((path) => ['--image', path]),
    ];
    const args = threadId
      ? ['exec', 'resume', '-c', 'sandbox_mode="read-only"', ...commonArgs, threadId, '-']
      : ['exec', '--sandbox', 'read-only', ...commonArgs, '-'];

    const completion = execFileAsync(binary, args, {
      cwd: workingDirectory,
      env: codexEnvironment(),
      timeout: timeoutMs,
      signal,
      maxBuffer: MAX_EVENT_BYTES,
      encoding: 'utf8',
    });
    completion.child.stdin.on('error', () => {
      // 子进程先退出时，execFile 的退出结果负责报告错误。
    });
    completion.child.stdin.end(prompt, 'utf8');

    let stdout;
    try {
      ({ stdout } = await completion);
    } catch (error) {
      if (signal?.aborted) throw error;
      if (error.killed) {
        throw new Error(`Codex 在 ${timeoutMs / 1000} 秒内未完成。`);
      }
      throw new Error(`Codex 进程退出失败（${error.code ?? error.signal ?? 'unknown'}）。`);
    }

    let events;
    try {
      events = stdout.split('\n').filter((line) => line.trim()).map((line) => JSON.parse(line));
    } catch {
      throw new Error('Codex 返回的轮次事件格式无效。');
    }
    const replyThreadId = events.find((event) => event.type === 'thread.started')?.thread_id;
    const completed = events.some((event) => event.type === 'turn.completed');
    if (!completed || !replyThreadId || (threadId && replyThreadId !== threadId)) {
      throw new Error('Codex 未返回完整的轮次结果。');
    }

    const reply = (await readFile(replyPath, 'utf8')).trim();
    if (!reply) throw new Error('Codex 未返回最终回复。');
    return { threadId: replyThreadId, reply };
  } finally {
    await temporary.remove();
  }
}
