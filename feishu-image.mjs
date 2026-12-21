import { createHash, randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, open, rename, rm } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

const IMAGE_EXTENSIONS = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/bmp', 'bmp'],
  ['image/tiff', 'tiff'],
  ['image/heic', 'heic'],
  ['image/heif', 'heif'],
  ['image/avif', 'avif'],
]);

const SCOPE_DENIED_CODES = new Set([99991672, 99991679]);
const MAX_ERROR_BODY_BYTES = 8_192;

class FeishuImageError extends Error {
  constructor(message, userMessage) {
    super(message);
    this.userMessage = userMessage;
  }
}

async function readErrorCode(body) {
  if (!body?.[Symbol.asyncIterator]) return body?.code;
  try {
    const chunks = [];
    let size = 0;
    for await (const value of body) {
      const chunk = Buffer.from(value);
      size += chunk.length;
      if (size > MAX_ERROR_BODY_BYTES) return undefined;
      chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')).code;
  } catch {
    return undefined;
  }
}

function downloadError(code, status) {
  if (SCOPE_DENIED_CODES.has(Number(code)) || status === 403) {
    return new FeishuImageError(
      `飞书禁止下载图片（${code ?? status}）。`,
      '没有权限读取这张飞书图片。请检查机器人是否有获取单聊、群组消息权限（im:message:readonly），以及是否在原会话内。',
    );
  }
  return new FeishuImageError(
    `飞书图片下载失败（${code ?? status ?? 'unknown'}）。`,
    '无法下载这张飞书图片。请确认图片仍可访问后重试。',
  );
}

async function detectExtension(file) {
  const handle = await open(file, 'r');
  try {
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header);
    const bytes = header.subarray(0, bytesRead);
    const signature = bytes.toString('hex');
    if (signature.startsWith('89504e470d0a1a0a')) return 'png';
    if (signature.startsWith('ffd8ff')) return 'jpg';
    if (bytes.toString('ascii', 0, 6).match(/^GIF8[79]a$/)) return 'gif';
    if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'webp';
    if (signature.startsWith('424d')) return 'bmp';
    if (signature.startsWith('49492a00') || signature.startsWith('4d4d002a')) return 'tiff';
    if (bytes.toString('ascii', 4, 12) === 'ftypavif') return 'avif';
    return undefined;
  } finally {
    await handle.close();
  }
}

async function downloadImage(client, { messageId, imageKey }, directory, signal) {
  signal?.throwIfAborted();
  let resource;
  try {
    resource = await client.im.v1.messageResource.get({
      path: { message_id: messageId, file_key: imageKey },
      params: { type: 'image' },
    });
  } catch (error) {
    signal?.throwIfAborted();
    const code = await readErrorCode(error.response?.data);
    throw downloadError(code, error.response?.status);
  }

  const contentType = resource.headers?.['content-type']?.split(';')[0].trim().toLowerCase();
  const stream = resource.getReadableStream();
  if (contentType === 'application/json') throw downloadError(await readErrorCode(stream));

  const name = createHash('sha256').update(JSON.stringify([messageId, imageKey])).digest('hex');
  const partial = join(directory, `${name}-${randomUUID()}.part`);
  try {
    await pipeline(stream, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal });
    const extension = IMAGE_EXTENSIONS.get(contentType) ?? await detectExtension(partial);
    if (!extension) {
      throw new FeishuImageError('下载的资源未识别为图片。', '无法识别这张图片，请换成 PNG 或 JPEG 后重试。');
    }
    const imagePath = join(directory, `${name}.${extension}`);
    await rename(partial, imagePath);
    return imagePath;
  } catch (error) {
    if (signal?.aborted || error instanceof FeishuImageError) throw error;
    throw downloadError(error.code);
  } finally {
    await rm(partial, { force: true });
  }
}

/**
 * 下载飞书消息中的图片，按消息中图片的顺序返回绝对路径。
 * @param {object} client 飞书 SDK 客户端。
 * @param {{messageId: string, imageKey: string}[]} images 原消息 ID 和图片资源 Key。
 * @param {string} directory 存放图片的绝对目录。
 * @param {AbortSignal} [signal] 取消下载的信号。
 * @returns {Promise<string[]>} 按请求顺序排列的本地图片路径。
 */
export async function downloadFeishuImages(client, images, directory, signal) {
  if (!isAbsolute(directory)) throw new Error('图片下载目录必须为绝对路径。');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const paths = [];
  for (const image of images) {
    paths.push(await downloadImage(client, image, directory, signal));
  }
  return paths;
}
