import { createHash } from 'node:crypto';
import { lexer, walkTokens } from 'marked';

// 飞书限制整个请求体，计算时包含 content 的二次 JSON 转义。
const MAX_CARD_BYTES = 30_000;
const MAX_TABLES_PER_COMPONENT = 4;

function replyPayload(type, content, idempotencyKey) {
  const uuid = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 50);
  return { msg_type: type, content: JSON.stringify(content), uuid };
}

function validOpenId(openId) {
  return typeof openId === 'string' && /^ou_[\w-]+$/.test(openId);
}

/**
 * 生成原消息的短文本回执。
 */
export function buildReceipt(messageId, text, senderOpenId) {
  const prefix = validOpenId(senderOpenId) ? `<at user_id="${senderOpenId}"></at> ` : '';
  return replyPayload('text', { text: prefix + text }, `receipt:${messageId}`);
}

function cardContent(markdown, senderOpenId) {
  const elements = [{ tag: 'markdown', content: markdown }];
  if (validOpenId(senderOpenId)) {
    elements.unshift({ tag: 'markdown', content: `<at id=${senderOpenId}></at>` });
  }
  return { schema: '2.0', body: { elements } };
}

function countTables(token) {
  let count = 0;
  walkTokens([token], (item) => {
    if (item.type === 'table') count += 1;
  });
  return count;
}

function splitTable(markdown, fits) {
  const [title, divider, ...rows] = markdown.trimEnd().split('\n');
  const header = `${title}\n${divider}`;
  if (!rows.length || rows.some((row) => !fits(`${header}\n${row}`))) return [];

  const parts = [];
  let part = header;
  for (const row of rows) {
    if (!fits(`${part}\n${row}`)) {
      parts.push(part);
      part = header;
    }
    part += `\n${row}`;
  }
  parts.push(part);
  return parts;
}

function fenced(body, language) {
  let length = 3;
  for (const match of body.matchAll(/`{3,}/g)) length = Math.max(length, match[0].length + 1);
  const fence = '`'.repeat(length);
  return `${fence}${language}\n${body}\n${fence}`;
}

function splitLiteral(text, language, fits) {
  const points = Array.from(text);
  const parts = [];
  let start = 0;
  while (start < points.length) {
    let lower = start + 1;
    let upper = Math.min(start + MAX_CARD_BYTES, points.length);
    while (lower <= upper) {
      const end = Math.floor((lower + upper) / 2);
      if (fits(fenced(points.slice(start, end).join(''), language))) lower = end + 1;
      else upper = end - 1;
    }
    let end = upper;
    const newline = points.slice(start, end).lastIndexOf('\n');
    if (end < points.length && newline >= (end - start) / 2) end = start + newline + 1;
    if (end <= start) throw new Error('单个 Markdown 字符超过飞书卡片大小上限。');
    parts.push(fenced(points.slice(start, end).join(''), language));
    start = end;
  }
  return parts;
}

/**
 * 将 Markdown 按块拆成飞书 JSON 2.0 卡片，在首张卡片提及发送人。
 */
export function buildCardReplies(messageId, reply, senderOpenId) {
  const fits = (markdown) => {
    const payload = {
      msg_type: 'interactive',
      content: JSON.stringify(cardContent(markdown, senderOpenId)),
      uuid: '0'.repeat(50),
    };
    return Buffer.byteLength(JSON.stringify(payload)) <= MAX_CARD_BYTES;
  };
  const parts = [];
  let pending = '';
  let tables = 0;

  function flush() {
    if (pending.trim()) parts.push(pending.trimEnd());
    pending = '';
    tables = 0;
  }

  for (const token of lexer(reply, { gfm: true })) {
    const raw = token.type === 'code' ? token.raw : token.raw.replace(/<at(?=[\s/>])/gi, '&lt;at');
    const tableCount = countTables(token);
    if (tableCount <= MAX_TABLES_PER_COMPONENT && fits(raw)) {
      if (tables + tableCount > MAX_TABLES_PER_COMPONENT || !fits(pending + raw)) flush();
      pending += raw;
      tables += tableCount;
      continue;
    }

    flush();
    const tableParts = token.type === 'table' ? splitTable(raw, fits) : [];
    if (tableParts.length) {
      for (const part of tableParts) parts.push(part);
      continue;
    }
    const literal = token.type === 'code' ? token.text : token.raw;
    const language = token.type === 'code' ? token.lang?.match(/^[\w+-]{1,32}/)?.[0] ?? '' : '';
    for (const part of splitLiteral(literal, language, fits)) parts.push(part);
  }
  flush();
  if (!parts.length) parts.push(reply);
  return parts.map((part, index) => replyPayload(
    'interactive',
    cardContent(part, index === 0 ? senderOpenId : undefined),
    index === 0 ? messageId : `card:${messageId}:${index}`,
  ));
}
