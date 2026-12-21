import { DatabaseSync } from 'node:sqlite';
import { setImmediate, setTimeout } from 'node:timers/promises';

const CODEX_FAILURE_REPLY = '本机 Codex 未能完成这条消息。请查看桥接服务终端。';
const IMAGE_PROMPT = '请根据本轮附带的图片回答。如无具体问题，请简要描述图片。';
const REPLY_RETRY_DELAYS_MS = [1_000, 5_000];

/**
 * 提取图片及图文消息的文字，资源 Key 与原始消息一起持久化。
 */
function parseMessage(message) {
  const body = JSON.parse(message.content);
  if (message.message_type === 'text') return { prompt: body?.text, imageKeys: [] };
  if (message.message_type === 'image') return { prompt: '', imageKeys: [body?.image_key] };

  // 飞书接收的富文本通常是扁平语言结构，兼容带语言包装的图文消息。
  const post = Array.isArray(body?.content) ? body : body?.zh_cn ?? body?.en_us ?? body?.ja_jp;
  const lines = Array.isArray(post?.content) ? post.content.filter(Array.isArray) : [];
  const imageKeys = lines.flat().filter((item) => item?.tag === 'img').map((item) => item.image_key);
  const paragraphs = lines.map((line) => line
    .filter((item) => item?.tag === 'text' || item?.tag === 'a' || item?.tag === 'md')
    .map((item) => item.text ?? '').join(''));
  return { prompt: [post?.title, ...paragraphs].filter(Boolean).join('\n'), imageKeys };
}

/**
 * 处理飞书私聊和群里提及本机器人的消息。单个工作循环按顺序执行轮次。
 */
export function createBridge({ statePath, runCodex, sendReceipt, sendReply, allowedOpenIds, botOpenId, log, onFatal }) {
  const db = new DatabaseSync(statePath);
  try {
    // 持有数据库写锁，防止同一应用和工作目录启动两个处理进程。
    db.exec(`
      PRAGMA locking_mode = EXCLUSIVE;
      PRAGMA secure_delete = ON;
      BEGIN EXCLUSIVE;
      CREATE TABLE IF NOT EXISTS sessions (
        chat_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS messages (
        message_id TEXT PRIMARY KEY,
        chat_id TEXT NOT NULL,
        prompt TEXT,
        reply TEXT,
        completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1))
      );
      CREATE INDEX IF NOT EXISTS pending_messages ON messages (completed);
    `);
    const columns = db.prepare('PRAGMA table_info(messages)').all();
    if (!columns.some((column) => column.name === 'agent_request_id')) {
      db.exec('ALTER TABLE messages ADD COLUMN agent_request_id TEXT');
    }
    if (!columns.some((column) => column.name === 'sender_open_id')) {
      db.exec('ALTER TABLE messages ADD COLUMN sender_open_id TEXT');
    }
    if (!columns.some((column) => column.name === 'receipt_sent')) {
      // 升级前已入队的消息不补发确认。新消息入队时显式置为待确认。
      db.exec('ALTER TABLE messages ADD COLUMN receipt_sent INTEGER NOT NULL DEFAULT 1 CHECK (receipt_sent IN (0, 1))');
    }
    if (!columns.some((column) => column.name === 'image_keys')) {
      db.exec('ALTER TABLE messages ADD COLUMN image_keys TEXT');
    }
    if (!columns.some((column) => column.name === 'sent_reply_parts')) {
      db.exec('ALTER TABLE messages ADD COLUMN sent_reply_parts INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('COMMIT');
  } catch (error) {
    db.close();
    throw error;
  }

  const insertMessage = db.prepare(`
    INSERT INTO messages (message_id, chat_id, prompt, sender_open_id, receipt_sent, image_keys)
    VALUES (?, ?, ?, ?, 0, ?) ON CONFLICT (message_id) DO NOTHING
  `);
  const nextMessage = db.prepare(`
    SELECT message_id, chat_id, prompt, reply, agent_request_id, sender_open_id, image_keys, sent_reply_parts
    FROM messages WHERE completed = 0 ORDER BY rowid LIMIT 1
  `);
  const pendingReceipts = db.prepare(`
    SELECT message_id, sender_open_id
    FROM messages WHERE completed = 0 AND receipt_sent = 0 ORDER BY rowid
  `);
  const completeReceipt = db.prepare('UPDATE messages SET receipt_sent = 1 WHERE message_id = ?');
  const getSession = db.prepare('SELECT thread_id FROM sessions WHERE chat_id = ?');
  const saveSession = db.prepare(`
    INSERT INTO sessions (chat_id, thread_id) VALUES (?, ?)
    ON CONFLICT (chat_id) DO UPDATE SET thread_id = excluded.thread_id
  `);
  const saveReply = db.prepare('UPDATE messages SET reply = ?, prompt = NULL, image_keys = NULL WHERE message_id = ?');
  const saveRequest = db.prepare('UPDATE messages SET agent_request_id = ? WHERE message_id = ?');
  const saveReplyProgress = db.prepare('UPDATE messages SET sent_reply_parts = ? WHERE message_id = ?');
  const finishMessage = db.prepare(`
    UPDATE messages SET completed = 1, reply = NULL, agent_request_id = NULL, sender_open_id = NULL
    WHERE message_id = ?
  `);

  const stop = new AbortController();
  const receipts = new Map();
  let started = false;
  let current;

  function receive(event) {
    if (stop.signal.aborted) return;
    const { message, sender } = event;
    const openId = sender?.sender_id?.open_id;
    if (!message || sender?.sender_type !== 'user') return;
    if (message.message_type !== 'text' && message.message_type !== 'image' && message.message_type !== 'post') return;
    if (allowedOpenIds.size && !allowedOpenIds.has(openId)) return;
    if (!message.message_id || !message.chat_id) return;

    const isGroup = message.chat_type === 'group';
    if (!isGroup && message.chat_type !== 'p2p') return;
    const botMentions = isGroup && botOpenId
      ? message.mentions?.filter((mention) => mention.id?.open_id === botOpenId) ?? []
      : [];
    if (isGroup && !botMentions.length) return;

    let payload;
    try {
      payload = parseMessage(message);
    } catch {
      log.warn(`飞书消息解析失败（${message.message_id}）。`);
      return;
    }
    const imageKeys = [...new Set(payload.imageKeys.filter((key) => typeof key === 'string' && key.trim()))];
    if (message.message_type !== 'text' && !imageKeys.length) return;
    let prompt = typeof payload.prompt === 'string' ? payload.prompt : '';
    for (const { key } of botMentions) {
      if (key) prompt = prompt.replace(/@_user_\d+/g, (token) => token === key ? '' : token);
    }
    prompt = prompt.trim();
    if (!prompt && !imageKeys.length) return;

    const { changes } = insertMessage.run(
      message.message_id, message.chat_id, prompt || IMAGE_PROMPT, openId ?? null,
      imageKeys.length ? JSON.stringify(imageKeys) : null,
    );
    if (changes && started) queueReceipt(message.message_id, openId);
    wake();
  }

  function queueReceipt(messageId, senderOpenId) {
    if (receipts.has(messageId)) return;
    // 确认独立于 Codex 队列，且在事件回调返回后发送。
    const receipt = setImmediate().then(async () => {
      if (stop.signal.aborted) return;
      await sendReceipt(messageId, senderOpenId);
      completeReceipt.run(messageId);
      log.info(`已确认收到飞书消息 ${messageId}。`);
    }).catch((error) => {
      log.warn(`确认飞书消息 ${messageId} 失败（${error.message}）。`);
    });
    receipts.set(messageId, receipt);
  }

  function wake() {
    if (!started || stop.signal.aborted || current || !nextMessage.get()) return;
    // 等事件回调返回后再运行 Codex，飞书可在时限内确认投递。
    current = setImmediate()
      .then(drain)
      .catch((error) => {
        started = false;
        onFatal(error);
      })
      .finally(() => {
        current = undefined;
        wake();
      });
  }

  async function drain() {
    while (!stop.signal.aborted) {
      const message = nextMessage.get();
      if (!message) return;

      const { message_id: messageId, chat_id: chatId, sender_open_id: senderOpenId } = message;
      await receipts.get(messageId);
      if (stop.signal.aborted) return;
      let reply = message.reply;
      if (reply === null) {
        const threadId = getSession.get(chatId)?.thread_id;
        let result;
        try {
          log.info(`开始处理飞书消息 ${messageId}。`);
          result = await runCodex({
            prompt: message.prompt,
            images: JSON.parse(message.image_keys ?? '[]').map((imageKey) => ({ messageId, imageKey })),
            threadId,
            messageId,
            requestId: message.agent_request_id,
            rememberSession: (id) => saveSession.run(chatId, id),
            rememberRequest: (id) => saveRequest.run(id, messageId),
            signal: stop.signal,
          });
          reply = result.reply;
        } catch (error) {
          if (stop.signal.aborted) return;
          log.error(`${messageId} ${error.message}`);
          reply = error.userMessage ?? CODEX_FAILURE_REPLY;
        }

        // 先保存回复和线程，再调飞书。重试发送时可复用同一回复。
        db.exec('BEGIN');
        try {
          if (result) saveSession.run(chatId, result.threadId);
          saveReply.run(reply, messageId);
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }

      let nextPart = message.sent_reply_parts;
      for (let attempt = 0; !stop.signal.aborted; attempt += 1) {
        try {
          await sendReply(messageId, reply, senderOpenId, {
            nextPart,
            rememberPart(part) {
              saveReplyProgress.run(part, messageId);
              nextPart = part;
            },
            signal: stop.signal,
          });
        } catch (error) {
          if (stop.signal.aborted) return;
          log.error(`回复飞书消息 ${messageId} 失败（${error.message}）。`);
          const delay = REPLY_RETRY_DELAYS_MS[attempt];
          if (delay !== undefined) {
            await setTimeout(delay, undefined, { signal: stop.signal }).catch((error) => {
              if (!stop.signal.aborted) throw error;
            });
            continue;
          }
          finishMessage.run(messageId);
          break;
        }
        finishMessage.run(messageId);
        log.info(`已回复飞书消息 ${messageId}。`);
        break;
      }
      receipts.delete(messageId);
    }
  }

  return {
    receive,
    start() {
      started = true;
      for (const message of pendingReceipts.iterate()) {
        queueReceipt(message.message_id, message.sender_open_id);
      }
      wake();
    },
    async close() {
      stop.abort();
      await current;
      await Promise.all(receipts.values());
      db.close();
    },
  };
}
