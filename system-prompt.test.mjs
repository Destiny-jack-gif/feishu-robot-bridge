import assert from 'node:assert/strict';
import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prependSystemPrompt } from './system-prompt.mjs';

test('每轮读取最新的系统提示词，保留飞书原文和多行格式', async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'feishu-prompt-test-'));
  const file = join(directory.path, 'system-prompt.md');
  await writeFile(file, '回复使用中文。\n保留代码格式。\n');
  assert.equal(
    await prependSystemPrompt('第一轮\n保留这里的换行', file),
    '## 系统提示词\n\n回复使用中文。\n保留代码格式。\n\n## 飞书消息\n\n第一轮\n保留这里的换行',
  );

  await writeFile(file, '用一句话回复。');
  assert.equal(
    await prependSystemPrompt('第二轮', file),
    '## 系统提示词\n\n用一句话回复。\n\n## 飞书消息\n\n第二轮',
  );

  await writeFile(file, ' \n');
  assert.equal(await prependSystemPrompt('第三轮', file), '第三轮');
});
