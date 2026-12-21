import assert from 'node:assert/strict';
import { mkdtempDisposable } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createBridge } from './bridge.mjs';
import { replyForMessage } from './orca.mjs';

const OWNER_OPEN_ID = 'ou_owner';

test('Orca 只回传对应飞书消息的助手回复', () => {
  const marker = '<!-- feishu-message: om_test -->';
  const entries = [
    { kind: 'message', role: 'user', text: `测试消息\n\n${marker}` },
    { kind: 'message', role: 'assistant', text: '已收到' },
    { kind: 'message', role: 'assistant', text: '本轮最终回复' },
    { kind: 'message', role: 'user', text: 'Orca 桌面输入的新问题' },
    { kind: 'message', role: 'assistant', text: '桌面会话的回复' },
  ];
  assert.equal(replyForMessage(entries, marker), '本轮最终回复');
  assert.equal(replyForMessage(entries, '<!-- feishu-message: om_missing -->'), undefined);
});

function textEvent(messageId, chatId, text) {
  return {
    sender: { sender_type: 'user', sender_id: { open_id: OWNER_OPEN_ID } },
    message: {
      message_id: messageId,
      chat_id: chatId,
      chat_type: 'p2p',
      message_type: 'text',
      content: JSON.stringify({ text }),
    },
  };
}

function testOptions(statePath, onFatal) {
  return {
    statePath,
    allowedOpenIds: new Set([OWNER_OPEN_ID]),
    async sendReceipt() {},
    log: { info() {}, warn() {}, error() {} },
    onFatal,
  };
}

test('处理授权私聊和对本机器人的群 @，按会话去重续聊', { timeout: 5_000 }, async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'feishu-bridge-test-'));
  const done = Promise.withResolvers();
  const codexCalls = [];
  const replies = [];
  const receipts = [];
  const bridge = createBridge({
    ...testOptions(join(directory.path, 'state.sqlite'), done.reject),
    botOpenId: 'ou_bridge_bot',
    async runCodex({ prompt, threadId }) {
      codexCalls.push([prompt, threadId]);
      return { threadId: threadId || `thread-for-${prompt}`, reply: `reply to ${prompt}` };
    },
    async sendReceipt(id, senderOpenId) {
      receipts.push([id, senderOpenId]);
    },
    async sendReply(id, reply, senderOpenId) {
      replies.push([id, reply, senderOpenId]);
      if (id === 'om_4') done.resolve();
    },
  });

  try {
    bridge.start();
    const group = textEvent('om_group', 'oc_group', 'group');
    group.message.chat_type = 'group';
    bridge.receive(group);
    group.message.mentions = [{ id: { open_id: 'ou_other_bot' }, key: '@_user_1' }];
    bridge.receive(group);
    const nonOwner = textEvent('om_other_user', 'oc_other', 'not owner');
    nonOwner.sender.sender_id.open_id = 'ou_other';
    bridge.receive(nonOwner);
    const image = textEvent('om_image', 'oc_1', 'image');
    image.message.message_type = 'image';
    bridge.receive(image);

    const first = textEvent('om_1', 'oc_1', 'first');
    bridge.receive(first);
    bridge.receive(first);
    bridge.receive(textEvent('om_2', 'oc_1', 'second'));
    bridge.receive(textEvent('om_3', 'oc_2', 'separate chat'));
    const mention = textEvent('om_4', 'oc_group', '@_user_1 群消息 @_user_10');
    mention.message.chat_type = 'group';
    mention.message.mentions = [{ id: { open_id: 'ou_bridge_bot' }, key: '@_user_1' }];
    bridge.receive(mention);

    await done.promise;
    assert.deepEqual(codexCalls, [
      ['first', undefined],
      ['second', 'thread-for-first'],
      ['separate chat', undefined],
      ['群消息 @_user_10', undefined],
    ]);
    assert.deepEqual(receipts, ['om_1', 'om_2', 'om_3', 'om_4'].map((id) => [id, OWNER_OPEN_ID]));
    assert.deepEqual(replies, [
      ['om_1', 'reply to first', OWNER_OPEN_ID],
      ['om_2', 'reply to second', OWNER_OPEN_ID],
      ['om_3', 'reply to separate chat', OWNER_OPEN_ID],
      ['om_4', 'reply to 群消息 @_user_10', OWNER_OPEN_ID],
    ]);
  } finally {
    await bridge.close();
  }
});

test('上一轮 Codex 正在运行时，新消息先发确认', { timeout: 5_000 }, async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'feishu-bridge-test-'));
  const running = Promise.withResolvers();
  const finishFirst = Promise.withResolvers();
  const receivedSecond = Promise.withResolvers();
  const done = Promise.withResolvers();
  const events = [];
  const bridge = createBridge({
    ...testOptions(join(directory.path, 'state.sqlite'), done.reject),
    async sendReceipt(id) {
      events.push(`receipt:${id}`);
      if (id === 'om_2') receivedSecond.resolve();
    },
    async runCodex({ messageId }) {
      events.push(`start:${messageId}`);
      if (messageId === 'om_1') {
        running.resolve();
        await finishFirst.promise;
      }
      return { threadId: 'thread-1', reply: 'completed' };
    },
    async sendReply(id) {
      events.push(`reply:${id}`);
      if (id === 'om_2') done.resolve();
    },
  });

  try {
    bridge.start();
    bridge.receive(textEvent('om_1', 'oc_1', 'first'));
    await running.promise;
    bridge.receive(textEvent('om_2', 'oc_1', 'second'));
    await receivedSecond.promise;
    assert.deepEqual(events, ['receipt:om_1', 'start:om_1', 'receipt:om_2']);

    finishFirst.resolve();
    await done.promise;
    assert.deepEqual(events, [
      'receipt:om_1', 'start:om_1', 'receipt:om_2', 'reply:om_1', 'start:om_2', 'reply:om_2',
    ]);
  } finally {
    finishFirst.resolve();
    await bridge.close();
  }
});

test('私聊图片和群里 @ 的图文消息进入原会话并带上图片资源', { timeout: 5_000 }, async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'feishu-bridge-test-'));
  const done = Promise.withResolvers();
  const requests = [];
  const responses = [];
  const bridge = createBridge({
    ...testOptions(join(directory.path, 'state.sqlite'), done.reject),
    botOpenId: 'ou_bridge_bot',
    async runCodex({ prompt, images }) {
      requests.push({ prompt, images });
      return { threadId: 'thread-1', reply: '图片已处理' };
    },
    async sendReply(id, reply, senderOpenId) {
      responses.push({ id, reply, senderOpenId });
      if (id === 'om_post') done.resolve();
    },
  });

  try {
    bridge.start();
    const image = textEvent('om_image', 'oc_private', '');
    image.message.message_type = 'image';
    image.message.content = JSON.stringify({ image_key: 'img_private' });
    bridge.receive(image);
    bridge.receive(image);

    const post = textEvent('om_post', 'oc_group', '');
    post.message.chat_type = 'group';
    post.message.message_type = 'post';
    post.message.content = JSON.stringify({ content: [[
      { tag: 'at', user_id: 'ou_bridge_bot' },
      { tag: 'text', text: '这张截图显示了什么？' },
      { tag: 'img', image_key: 'img_group' },
    ]] });
    bridge.receive(post);
    post.message.mentions = [{ id: { open_id: 'ou_bridge_bot' }, key: '@_user_1' }];
    bridge.receive(post);

    await done.promise;
    assert.equal(requests.length, 2);
    assert.match(requests[0].prompt, /简要描述图片/);
    assert.deepEqual(requests[0].images, [{ messageId: 'om_image', imageKey: 'img_private' }]);
    assert.deepEqual(requests[1], {
      prompt: '这张截图显示了什么？',
      images: [{ messageId: 'om_post', imageKey: 'img_group' }],
    });
    assert.deepEqual(responses.map(({ senderOpenId }) => senderOpenId), [OWNER_OPEN_ID, OWNER_OPEN_ID]);
  } finally {
    await bridge.close();
  }
});

test('重启后复用已生成回复，保存过的会话可以继续', { timeout: 5_000 }, async () => {
  await using directory = await mkdtempDisposable(join(tmpdir(), 'feishu-bridge-test-'));
  const firstSend = Promise.withResolvers();
  const statePath = join(directory.path, 'state.sqlite');
  const original = textEvent('om_1', 'oc_1', 'first');
  const before = createBridge({
    ...testOptions(statePath, firstSend.reject),
    async runCodex() {
      return { threadId: 'thread-1', reply: 'first reply' };
    },
    async sendReply(id, reply, senderOpenId, { nextPart, rememberPart }) {
      assert.equal(nextPart, 0);
      rememberPart(1);
      firstSend.resolve();
      throw new Error('模拟飞书发送失败');
    },
  });
  try {
    before.start();
    before.receive(original);
    await firstSend.promise;
  } finally {
    await before.close();
  }

  const done = Promise.withResolvers();
  const codexCalls = [];
  const replies = [];
  const receipts = [];
  const resumedParts = [];
  const after = createBridge({
    ...testOptions(statePath, done.reject),
    async sendReceipt(id) {
      receipts.push(id);
    },
    async runCodex({ prompt, threadId }) {
      codexCalls.push([prompt, threadId]);
      return { threadId, reply: 'second reply' };
    },
    async sendReply(id, reply, senderOpenId, { nextPart }) {
      resumedParts.push(nextPart);
      replies.push([id, reply]);
      if (id === 'om_2') done.resolve();
    },
  });
  try {
    after.start();
    after.receive(original);
    after.receive(textEvent('om_2', 'oc_1', 'second'));
    await done.promise;
    assert.deepEqual(codexCalls, [['second', 'thread-1']]);
    assert.deepEqual(receipts, ['om_2']);
    assert.deepEqual(resumedParts, [1, 0]);
    assert.deepEqual(replies, [['om_1', 'first reply'], ['om_2', 'second reply']]);
  } finally {
    await after.close();
  }
});
