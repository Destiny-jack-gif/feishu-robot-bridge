import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

/**
 * 读取本轮使用的系统提示词，在飞书消息前附加独立的提示词段落。
 */
export async function prependSystemPrompt(prompt, configuredFile) {
  const path = resolve(import.meta.dirname, configuredFile || 'system-prompt.md');
  let systemPrompt;
  try {
    systemPrompt = (await readFile(path, 'utf8')).trim();
  } catch (error) {
    if (!configuredFile && error.code === 'ENOENT') return prompt;
    throw new Error(`无法读取系统提示词文件 ${path}（${error.code ?? 'unknown'}）。`);
  }

  if (!systemPrompt) return prompt;
  return `## 系统提示词\n\n${systemPrompt}\n\n## 飞书消息\n\n${prompt}`;
}
