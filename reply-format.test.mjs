import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildCardReplies, buildReceipt } from './reply-format.mjs';

const MESSAGE_ID = 'om_test';
const SENDER_ID = 'ou_sender';

function markdown(card) {
  return JSON.parse(card.content).body.elements.at(-1).content;
}

test('回执使用短文本，最终卡片保留 Markdown 与原生提及', () => {
  const reply = '# 答案\n\n| 结果 |\n| --- |\n| 成功 |\n\n```js\nconst n = 1;\n```';
  const receipt = buildReceipt(MESSAGE_ID, '收到，正在处理中～', SENDER_ID);
  assert.equal(receipt.msg_type, 'text');
  assert.equal(JSON.parse(receipt.content).text, '<at user_id="ou_sender"></at> 收到，正在处理中～');

  const [card, extra] = buildCardReplies(MESSAGE_ID, reply, SENDER_ID);
  assert.equal(extra, undefined);
  assert.equal(card.msg_type, 'interactive');
  assert.notEqual(card.uuid, receipt.uuid);
  assert.deepEqual(JSON.parse(card.content), {
    schema: '2.0',
    body: { elements: [
      { tag: 'markdown', content: '<at id=ou_sender></at>' },
      { tag: 'markdown', content: reply },
    ] },
  });
});

test('长代码块和表格拆分后都符合请求大小，续卡不重复提及', () => {
  const code = '```js\n' + 'console.log("中文");\n'.repeat(3000) + '```';
  const header = '| 行号 | 内容 |\n| --- | --- |';
  const rows = Array.from({ length: 1000 }, (_, index) => `| ${index} | ${'内容'.repeat(12)} |`);
  const reply = `${code}\n\n${header}\n${rows.join('\n')}`;
  const parts = buildCardReplies(MESSAGE_ID, reply, SENDER_ID);
  const codeParts = parts.map(markdown).filter((part) => part.startsWith('```js\n'));
  const tableParts = parts.map(markdown).filter((part) => part.startsWith(header));

  assert.ok(codeParts.length > 1);
  assert.ok(tableParts.length > 1);
  assert.ok(codeParts.every((part) => part.endsWith('\n```')));
  assert.equal(codeParts.join('\n').match(/console\.log/g).length, 3000);
  assert.deepEqual(tableParts.flatMap((part) => part.split('\n').slice(2)), rows);
  assert.ok(parts.every((part) => Buffer.byteLength(JSON.stringify(part)) <= 30_000));
  assert.equal(new Set(parts.map((part) => part.uuid)).size, parts.length);
  assert.equal(parts.filter((part) => part.content.includes('<at id=ou_sender>')).length, 1);
  assert.deepEqual(buildCardReplies(MESSAGE_ID, reply, SENDER_ID), parts);
});

test('单个 Markdown 组件最多四个表格', () => {
  const table = '| head |\n| --- |\n| data |';
  const parts = buildCardReplies(MESSAGE_ID, Array(5).fill(table).join('\n\n'), SENDER_ID);
  assert.deepEqual(parts.map((part) => markdown(part).match(/\| head \|/g).length), [4, 1]);
});
