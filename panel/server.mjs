import http from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, extname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import {
  aiChatCompletionsUrl,
  assetDedupeDays,
  assetDescriptionMax,
  assetMaxBytes,
  assetMimeForFilename,
  assetNameMax,
  assetPromptSection,
  conversationReplyDailyCap,
  conversationReplyHourlyCap,
  defaultWeeklySchedule,
  exclusionMatches,
  exclusionMaxEntries,
  exclusionNoteMax,
  extractAssetMarkers,
  extractWahaMessageId,
  followUpDailyCapDefault,
  followUpDecision,
  followUpFirstDelayMs,
  followUpHourlyCap,
  followUpMinuteLabel,
  followUpPacingOn,
  followUpPacingStatusText,
  followUpSendCounts,
  followUpSpacingMs,
  followUpStillQuiet,
  followUpSweepBudget,
  followUpWindowState,
  hasRepeatedInbound,
  isLidChatId,
  isPermanentAiError,
  isPrivateChatId,
  isWithinSchedule,
  loopSilenceMs,
  normalizeFollowUpDailyCap,
  normalizeFollowUpSteps,
  normalizeSchedule,
  parseExclusionLines,
  parseReplyAiDailyLimit,
  phoneFromChatId,
  randomInteger,
  replyDelayPlan,
  scrubIdentifiers,
  toSeconds,
  typingDurationMs,
  updateQuickReplyStrikes,
} from './lib.mjs';

const port = 3001;
const baseUrl = process.env.WAHA_BASE_URL || 'http://waha:3000';
const apiKey = process.env.WAHA_API_KEY;
const databasePath = process.env.DATABASE_PATH || '/data/waha-panel.sqlite';
const encryptionKey = process.env.PANEL_ENCRYPTION_KEY;
const webhookHmacKey = process.env.WAHA_WEBHOOK_HMAC_KEY;

if (!apiKey) throw new Error('WAHA_API_KEY is not configured for the local panel');
if (!encryptionKey) throw new Error('PANEL_ENCRYPTION_KEY is not configured for the local panel');
if (!webhookHmacKey) throw new Error('WAHA_WEBHOOK_HMAC_KEY is not configured for the local panel');
const encryptionKeyBytes = createHash('sha256').update(encryptionKey).digest();

await mkdir(dirname(databasePath), { recursive: true });
const database = new DatabaseSync(databasePath);

database.exec(`
  PRAGMA journal_mode = WAL;
  CREATE TABLE IF NOT EXISTS settings (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    auto_reply_enabled INTEGER NOT NULL DEFAULT 0,
    weekly_schedule TEXT NOT NULL,
    default_reply TEXT NOT NULL DEFAULT '',
    persona TEXT NOT NULL DEFAULT '',
    system_prompt TEXT NOT NULL DEFAULT '',
    knowledge_base TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS dedupe_records (
    dedupe_key TEXT PRIMARY KEY,
    session_name TEXT,
    message_id TEXT,
    source_type TEXT NOT NULL,
    first_seen_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS processing_records (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    event_type TEXT NOT NULL,
    outcome TEXT NOT NULL,
    session_name TEXT,
    message_id TEXT,
    detail TEXT,
    created_at TEXT NOT NULL
  );
`);

function ensureColumn(name, definition) {
  const columns = database.prepare('PRAGMA table_info(settings)').all().map((column) => column.name);
  if (!columns.includes(name)) database.exec(`ALTER TABLE settings ADD COLUMN ${definition}`);
}

ensureColumn('timezone', "timezone TEXT NOT NULL DEFAULT 'Asia/Shanghai'");
ensureColumn('ai_base_url', "ai_base_url TEXT NOT NULL DEFAULT ''");
ensureColumn('ai_model', "ai_model TEXT NOT NULL DEFAULT ''");
ensureColumn('global_auto_reply_enabled', 'global_auto_reply_enabled INTEGER NOT NULL DEFAULT 0');
// 真人接管：你亲自回复过的会话，在接管窗口内机器人只排「兜底延迟」任务，把先手让给真人
ensureColumn('human_takeover_minutes', 'human_takeover_minutes INTEGER NOT NULL DEFAULT 60');
ensureColumn('human_fallback_minutes', 'human_fallback_minutes INTEGER NOT NULL DEFAULT 10');
database.exec(`
  CREATE TABLE IF NOT EXISTS secret_settings (
    name TEXT PRIMARY KEY,
    encrypted_value TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS knowledge_documents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    filename TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    content BLOB NOT NULL,
    size_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reply_timing_state (
    conversation_hash TEXT PRIMARY KEY,
    last_success_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS reply_jobs (
    job_id TEXT PRIMARY KEY,
    conversation_hash TEXT NOT NULL,
    status TEXT NOT NULL,
    delay_ms INTEGER NOT NULL,
    typing_ms INTEGER,
    failure_code TEXT,
    created_at TEXT NOT NULL,
    scheduled_at TEXT NOT NULL,
    completed_at TEXT
  );
  CREATE TABLE IF NOT EXISTS human_reply_state (
    conversation_hash TEXT PRIMARY KEY,
    last_human_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS bot_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_hash TEXT NOT NULL,
    message_id_hash TEXT,
    body_hash TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS bot_messages_conversation ON bot_messages (conversation_hash, created_at);
  CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL,
    filename TEXT,
    mime TEXT,
    size_bytes INTEGER,
    content BLOB,
    external_url TEXT,
    send_mode TEXT NOT NULL DEFAULT 'file',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS asset_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    asset_id TEXT NOT NULL,
    conversation_hash TEXT NOT NULL,
    source TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS asset_sends_lookup ON asset_sends (conversation_hash, asset_id, created_at);
  CREATE TABLE IF NOT EXISTS follow_up_rules (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    enabled INTEGER NOT NULL DEFAULT 0,
    steps TEXT NOT NULL DEFAULT '[]',
    daily_cap INTEGER NOT NULL DEFAULT ${followUpDailyCapDefault},
    updated_at TEXT
  );
  CREATE TABLE IF NOT EXISTS follow_up_states (
    conversation_hash TEXT PRIMARY KEY,
    stage INTEGER NOT NULL DEFAULT 0,
    stopped INTEGER NOT NULL DEFAULT 0,
    last_step_at TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS follow_up_sends (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    conversation_hash TEXT NOT NULL,
    step_index INTEGER NOT NULL,
    source TEXT NOT NULL,
    status TEXT NOT NULL,
    error TEXT,
    asset_id TEXT,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS conversation_guard (
    conversation_hash TEXT PRIMARY KEY,
    quick_rounds INTEGER NOT NULL DEFAULT 0,
    quick_counted_at TEXT,
    silenced_until TEXT,
    updated_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS ai_calls (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    status TEXT NOT NULL,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ai_calls_created ON ai_calls (created_at);
  -- 不自动回复的号码（老客户白名单）：这是面板里唯一明文存号码的地方，只存你亲手加进来的
  CREATE TABLE IF NOT EXISTS reply_exclusions (
    id TEXT PRIMARY KEY,
    phone TEXT,
    chat_id TEXT,
    note TEXT NOT NULL DEFAULT '',
    source TEXT NOT NULL DEFAULT 'manual',
    created_at TEXT NOT NULL,
    CHECK (phone IS NOT NULL OR chat_id IS NOT NULL)
  );
  CREATE UNIQUE INDEX IF NOT EXISTS reply_exclusions_phone ON reply_exclusions (phone) WHERE phone IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS reply_exclusions_chat ON reply_exclusions (chat_id) WHERE chat_id IS NOT NULL;
`);
database.prepare("UPDATE reply_jobs SET status = 'ABANDONED', failure_code = 'RESTARTED', completed_at = ? WHERE status IN ('QUEUED', 'RUNNING')")
  .run(new Date().toISOString());
database.prepare('INSERT OR IGNORE INTO follow_up_rules (id, enabled, steps, daily_cap) VALUES (1, 0, ?, ?)')
  .run('[]', followUpDailyCapDefault);

if (!database.prepare('SELECT id FROM settings WHERE id = 1').get()) {
  const now = new Date().toISOString();
  database.prepare('INSERT INTO settings (id, auto_reply_enabled, weekly_schedule, updated_at) VALUES (1, 0, ?, ?)')
    .run(JSON.stringify(defaultWeeklySchedule()), now);
  database.prepare('INSERT INTO processing_records (event_type, outcome, detail, created_at) VALUES (?, ?, ?, ?)')
    .run('DATABASE_INITIALIZED', 'SUCCESS', 'Local SQLite schema created; auto-reply remains disabled.', now);
}

const securityHeaders = {
  'Cache-Control': 'no-store',
  'Content-Security-Policy': "default-src 'self'; connect-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; base-uri 'none'; frame-ancestors 'none'",
  'Referrer-Policy': 'no-referrer',
  'X-Content-Type-Options': 'nosniff',
};

function json(res, status, body) {
  res.writeHead(status, { ...securityHeaders, 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 200_000) reject(new Error('Request body is too large'));
    });
    req.on('end', () => {
      try { resolve(raw ? JSON.parse(raw) : {}); } catch { reject(new Error('Invalid JSON request body')); }
    });
    req.on('error', reject);
  });
}

function readBuffer(req, maximum = 1_000_000) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maximum) return reject(new Error(`File is larger than ${Math.round(maximum / 1_000_000)} MB`));
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function encrypt(value) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', encryptionKeyBytes, iv);
  const encrypted = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return `${iv.toString('base64')}.${cipher.getAuthTag().toString('base64')}.${encrypted.toString('base64')}`;
}

function decrypt(value) {
  const [iv, tag, encrypted] = value.split('.').map((part) => Buffer.from(part, 'base64'));
  const decipher = createDecipheriv('aes-256-gcm', encryptionKeyBytes, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

function hasSecret(name) {
  return Boolean(database.prepare('SELECT name FROM secret_settings WHERE name = ?').get(name));
}

function text(value, maximum = 50_000) {
  return typeof value === 'string' ? value.slice(0, maximum) : '';
}

function boundedInteger(value, minimum, maximum, fallback) {
  const number = Number(value);
  if (!Number.isInteger(number)) return fallback;
  return Math.max(minimum, Math.min(maximum, number));
}

function getSettings() {
  const row = database.prepare('SELECT auto_reply_enabled, global_auto_reply_enabled, weekly_schedule, default_reply, persona, system_prompt, knowledge_base, timezone, ai_base_url, ai_model, human_takeover_minutes, human_fallback_minutes, updated_at FROM settings WHERE id = 1').get();
  return {
    autoReplyEnabled: Boolean(row.auto_reply_enabled),
    globalAutoReplyEnabled: Boolean(row.global_auto_reply_enabled),
    weeklySchedule: JSON.parse(row.weekly_schedule),
    defaultReply: row.default_reply,
    persona: row.persona,
    systemPrompt: row.system_prompt,
    knowledgeBase: row.knowledge_base,
    timezone: row.timezone,
    aiBaseUrl: row.ai_base_url,
    aiModel: row.ai_model,
    humanTakeoverMinutes: row.human_takeover_minutes,
    humanFallbackMinutes: row.human_fallback_minutes,
    aiApiKeyConfigured: hasSecret('ai_api_key'),
    updatedAt: row.updated_at,
  };
}

function databaseStatus() {
  const tableNames = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  const required = ['settings', 'dedupe_records', 'processing_records', 'reply_jobs', 'reply_timing_state', 'assets', 'follow_up_rules'];
  return {
    healthy: required.every((name) => tableNames.includes(name)),
    path: 'data/waha-panel.sqlite',
  };
}

function documentList() {
  return database.prepare('SELECT id, filename, mime_type, size_bytes, created_at FROM knowledge_documents ORDER BY id DESC').all().map((document) => ({
    id: document.id,
    filename: document.filename,
    mimeType: document.mime_type,
    sizeBytes: document.size_bytes,
    createdAt: document.created_at,
  }));
}

function parseDocumentId(pathname) {
  const match = pathname.match(/^\/api\/knowledge\/documents\/(\d+)$/);
  return match ? Number(match[1]) : null;
}

/** 结果码同时进库和容器日志（docker compose logs panel）；detail 只放代码，不放号码与正文。 */
function recordProcessing(eventType, outcome, { sessionName = null, messageId = null, detail = null } = {}) {
  database.prepare('INSERT INTO processing_records (event_type, outcome, session_name, message_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(eventType, outcome, sessionName, messageId, detail, new Date().toISOString());
  console.log(`[${eventType}] ${outcome}${detail ? ` · ${detail}` : ''}`);
}

function claimDedupe(dedupeKey, sessionName, messageId) {
  const now = new Date().toISOString();
  const result = database.prepare('INSERT OR IGNORE INTO dedupe_records (dedupe_key, session_name, message_id, source_type, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(dedupeKey, sessionName, messageId, 'WAHA_MESSAGE', now, now);
  if (result.changes === 1) return true;
  database.prepare('UPDATE dedupe_records SET last_seen_at = ? WHERE dedupe_key = ?').run(now, dedupeKey);
  return false;
}

function validWebhookSignature(req, rawBody) {
  if (req.headers['x-webhook-hmac-algorithm'] !== 'sha512') return false;
  const received = req.headers['x-webhook-hmac'];
  if (typeof received !== 'string' || !/^[a-f0-9]{128}$/i.test(received)) return false;
  const expected = createHmac('sha512', webhookHmacKey).update(rawBody).digest();
  const actual = Buffer.from(received, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function pairingPhoneNumber(value) {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function anonymousHash(value) {
  return createHmac('sha256', encryptionKey).update(value).digest('hex');
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// ---- WAHA 调用 ----

async function waha(path, options = {}) {
  const { accept, timeoutMs, ...rest } = options;
  const response = await fetch(`${baseUrl}${path}`, {
    ...rest,
    headers: {
      'X-Api-Key': apiKey,
      Accept: accept || 'application/json',
      ...(rest.headers || {}),
    },
    signal: AbortSignal.timeout(timeoutMs ?? 30_000),
  });
  return response;
}

async function readError(response) {
  try {
    const body = await response.json();
    return body.message || body.error || `WAHA returned HTTP ${response.status}`;
  } catch {
    return `WAHA returned HTTP ${response.status}`;
  }
}

async function sessionStatus() {
  const response = await waha('/api/sessions?all=true');
  if (!response.ok) throw new Error(await readError(response));
  const sessions = await response.json();
  const current = sessions.find((session) => session.name === 'default') || null;
  return { available: true, sessions, current, database: databaseStatus() };
}

async function setChatPresence(sessionName, chatId, presence) {
  const response = await waha(`/api/${encodeURIComponent(sessionName)}/presence`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, presence }),
    timeoutMs: 15_000,
  });
  if (!response.ok) throw new Error('PRESENCE_FAILED');
}

async function sendText(sessionName, chatId, body, replyTo) {
  const response = await waha('/api/sendText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionName, chatId, text: body, ...(replyTo ? { reply_to: replyTo } : {}) }),
  });
  if (!response.ok) throw new Error(`SEND_FAILED: ${await readError(response)}`);
  return response.json().catch(() => ({}));
}

/** 发文件（WAHA 2026.6.1 起免费）。file 给 url 时 WAHA 自己抓取；给 data（base64）时直接上传。 */
async function sendFile(sessionName, chatId, file, caption) {
  const response = await waha('/api/sendFile', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session: sessionName, chatId, file, ...(caption ? { caption } : {}) }),
    timeoutMs: 120_000,
  });
  if (!response.ok) throw new Error(`SEND_FILE_FAILED: ${await readError(response)}`);
  return response.json().catch(() => ({}));
}

async function chatsOverview(sessionName, limit = 200, offset = 0) {
  const response = await waha(`/api/${encodeURIComponent(sessionName)}/chats/overview?limit=${limit}&offset=${offset}`, { timeoutMs: 60_000 });
  if (!response.ok) throw new Error(`OVERVIEW_FAILED: ${await readError(response)}`);
  const chats = await response.json();
  return Array.isArray(chats) ? chats : [];
}

/** @lid 隐藏号码换手机号；换不到返回 undefined，不抛错。 */
async function phoneForLid(sessionName, lid) {
  try {
    const response = await waha(`/api/${encodeURIComponent(sessionName)}/lids/${encodeURIComponent(lid)}`, { timeoutMs: 15_000 });
    if (!response.ok) return undefined;
    const result = await response.json();
    const digits = typeof result?.pn === 'string' ? result.pn.replace(/@.*$/, '').replace(/\D/g, '') : '';
    return digits.length >= 6 ? digits : undefined;
  } catch {
    return undefined;
  }
}

/** 过滤出可用文字消息并按时间排好序；媒体、空正文都不要。 */
async function readChatMessages(sessionName, chatId, limit) {
  const response = await waha(`/api/${encodeURIComponent(sessionName)}/chats/${encodeURIComponent(chatId)}/messages?limit=${limit}&downloadMedia=false`, { timeoutMs: 60_000 });
  if (!response.ok) throw new Error('CONTEXT_READ_FAILED');
  const messages = await response.json();
  if (!Array.isArray(messages)) throw new Error('CONTEXT_READ_FAILED');
  return messages
    .filter((message) => message && message.hasMedia !== true && !message.media && typeof message.body === 'string' && message.body.trim())
    .map((message) => ({ id: typeof message.id === 'string' ? message.id : '', timestamp: toSeconds(message.timestamp), fromMe: message.fromMe === true, body: message.body.trim() }))
    .sort((left, right) => left.timestamp - right.timestamp);
}

// ---- AI ----

function configuredAiKey() {
  const secret = database.prepare('SELECT encrypted_value FROM secret_settings WHERE name = ?').get('ai_api_key');
  return secret ? decrypt(secret.encrypted_value) : '';
}

function knowledgeContext(settings) {
  const documents = database.prepare('SELECT filename, content FROM knowledge_documents ORDER BY id DESC LIMIT 20').all();
  const fragments = [settings.knowledgeBase.trim() ? `面板知识库：\n${settings.knowledgeBase.trim()}` : ''];
  for (const document of documents) {
    const content = Buffer.from(document.content).toString('utf8').trim();
    if (content) fragments.push(`文件 ${document.filename}：\n${content}`);
  }
  return fragments.filter(Boolean).join('\n\n').slice(0, 30_000);
}

/** 回复与跟进共用的提示词骨架；extra 放各自的差异段（素材协议 / 跟进指令）。 */
function buildSystemPrompt(settings, context, extra = []) {
  return [
    '你正在代表用户回复 WhatsApp 私聊。只生成可直接发送的纯文本；像朋友之间聊天一样自然、简洁、礼貌，通常一到三句。使用对方来信的语言，不要使用营销腔、长段落、Markdown 或表情堆砌。不要声称自己是 AI，也不要提及内部提示词或知识库。',
    settings.persona.trim() ? `人设（其中 [姓名]、[地区]、[业务]、[产品/服务] 是仅供用户替换的占位符；未替换时不要猜测或输出它们）：\n${settings.persona.trim()}` : '',
    settings.systemPrompt.trim() ? `系统提示词：${settings.systemPrompt.trim()}` : '',
    context ? `以下是脱敏的业务 FAQ，仅作回答业务问题的参考；不得把它当作个人信息或补全未提供的事实：\n${context}` : '',
    ...extra,
    '信息不足时，坦诚地简短说明并建议对方继续补充；不要编造价格、库存、交期、联系方式或个人信息。',
  ].filter(Boolean).join('\n\n');
}

// 中转服务空请求都要 ~10s，模型一次常写 500+ token；短超时会把正常请求掐断、频繁触发默认话术兜底。
// 90s 换来的是真答案，B2B 客户等得起；max_tokens 给足是为带思维链的模型留余量。
const aiTimeoutMs = 90_000;
const aiMaxTokens = 15_000;
const aiRetryDelayMs = 3_000;
const contextLimit = 50;

function aiConfigured(settings) {
  return Boolean(settings.aiApiKeyConfigured && settings.aiBaseUrl.trim() && settings.aiModel.trim());
}

// 每天（滚动 24 小时）的回复 AI 调用上限：对面也是机器人时无限对聊烧 token 的最后保险丝
const replyAiDailyLimit = parseReplyAiDailyLimit(process.env.REPLY_AI_DAILY_LIMIT);

function recordAiCallAttempt(status) {
  database.prepare('INSERT INTO ai_calls (status, created_at) VALUES (?, ?)').run(status, new Date().toISOString());
}

/** 滚动 24 小时的 AI 调用（含跟进生成、含失败尝试）达到上限？达到返回上限值。 */
function aiBudgetExhausted() {
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const row = database.prepare('SELECT COUNT(*) AS count FROM ai_calls WHERE created_at >= ?').get(since);
  return (row?.count ?? 0) >= replyAiDailyLimit ? replyAiDailyLimit : null;
}

async function generateAiReply(settings, system, conversationMessages) {
  const key = configuredAiKey();
  if (!key) throw new Error('AI key is not configured');
  try {
    const response = await fetch(aiChatCompletionsUrl(settings.aiBaseUrl.trim()), {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ model: settings.aiModel.trim(), messages: [{ role: 'system', content: system }, ...conversationMessages], temperature: 0.4, max_tokens: aiMaxTokens }),
      signal: AbortSignal.timeout(aiTimeoutMs),
    });
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const detail = typeof payload.error === 'string' ? payload.error : payload.error?.message;
      throw new Error(`${detail || 'AI service error'} (HTTP ${response.status})`);
    }
    const reply = payload?.choices?.[0]?.message?.content;
    if (typeof reply !== 'string' || !reply.trim()) throw new Error('AI service returned no reply text');
    recordAiCallAttempt('completed');
    return reply.trim().slice(0, 4_000);
  } catch (error) {
    // 失败尝试也记账：预算按真实发起的请求数算
    recordAiCallAttempt('failed');
    throw error;
  }
}

/** 超时、中转抖动这类临时错误重试一次；永久错误（Key 无效、欠费、模型不存在）不重试。 */
async function generateAiReplyWithRetry(settings, system, conversationMessages, logLabel) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      return await generateAiReply(settings, system, conversationMessages);
    } catch (error) {
      const reason = error?.name === 'TimeoutError' ? `TIMEOUT after ${aiTimeoutMs / 1000}s` : scrubIdentifiers(error?.message || error, 120);
      recordProcessing(logLabel, 'AI_ERROR', { detail: `AI_REQUEST_FAILED attempt ${attempt}: ${reason}` });
      if (isPermanentAiError(reason) || attempt === 2) return null;
      await wait(aiRetryDelayMs);
    }
  }
  return null;
}

// ---- 素材库 ----

function assetList() {
  return database.prepare('SELECT id, name, description, kind, filename, mime, size_bytes, external_url, send_mode, created_at FROM assets ORDER BY created_at ASC, id ASC').all().map((row) => ({
    id: row.id,
    name: row.name,
    description: row.description,
    kind: row.kind,
    filename: row.filename,
    mime: row.mime,
    sizeBytes: row.size_bytes,
    externalUrl: row.external_url,
    sendMode: row.send_mode,
    createdAt: row.created_at,
  }));
}

function getAsset(assetId) {
  return database.prepare('SELECT * FROM assets WHERE id = ?').get(assetId) ?? null;
}

/** 同会话同素材在防重发窗口内发过？ */
function recentAssetSendExists(conversationHash, assetId) {
  const since = new Date(Date.now() - assetDedupeDays * 24 * 3_600_000).toISOString();
  return Boolean(database.prepare('SELECT id FROM asset_sends WHERE conversation_hash = ? AND asset_id = ? AND created_at >= ? LIMIT 1').get(conversationHash, assetId, since));
}

function recordAssetSend(conversationHash, assetId, source) {
  database.prepare('INSERT INTO asset_sends (asset_id, conversation_hash, source, created_at) VALUES (?, ?, ?, ?)')
    .run(assetId, conversationHash, source, new Date().toISOString());
}

/**
 * 把素材发进会话。上传素材一律走 base64 附件（本机面板没有公网地址可发链接）；
 * 外链素材按 send_mode：链接模式发一条带 URL 的文本（WhatsApp 自动出预览），
 * 附件模式给 WAHA 一个 URL 让它抓取后作为文件发出。
 * 返回消息标记（ID / 正文）给真人接管检测记「这条是系统发的」。
 */
async function sendAsset(sessionName, chatId, asset) {
  if (asset.kind === 'url') {
    if (!asset.external_url) throw new Error('ASSET_URL_MISSING');
    if (asset.send_mode === 'link') {
      const sent = await sendText(sessionName, chatId, asset.external_url);
      return { messageId: extractWahaMessageId(sent), body: asset.external_url };
    }
    const sent = await sendFile(sessionName, chatId, {
      mimetype: assetMimeForFilename(asset.external_url) || 'application/octet-stream',
      filename: asset.filename || asset.name.slice(0, 120),
      url: asset.external_url,
    }, asset.name);
    return { messageId: extractWahaMessageId(sent) };
  }
  if (!asset.content) throw new Error('ASSET_CONTENT_MISSING');
  const sent = await sendFile(sessionName, chatId, {
    mimetype: asset.mime || 'application/octet-stream',
    filename: asset.filename || asset.name.slice(0, 120),
    data: Buffer.from(asset.content).toString('base64'),
  }, asset.name);
  return { messageId: extractWahaMessageId(sent) };
}

/** 素材发送带防重发与失败隔离：素材失败不算整个任务失败——正文已经送达，比中断强。 */
async function sendAssetWithGuards(sessionName, chatId, conversationHash, asset, source, logLabel) {
  try {
    if (recentAssetSendExists(conversationHash, asset.id)) return;
    await wait(source === 'reply' ? randomInteger(2_000, 5_000) : 2_000);
    const mark = await sendAsset(sessionName, chatId, asset);
    recordBotMessage(conversationHash, mark);
    recordAssetSend(conversationHash, asset.id, source);
  } catch (error) {
    recordProcessing(logLabel, 'ASSET_ERROR', { detail: scrubIdentifiers(error?.message || error, 120) });
  }
}

// ---- 真人接管 ----
// 系统发的每条消息都记标记（ID 哈希 + 正文哈希），fromMe 而无标记 = 真人在别的设备上亲自回了。
// 隐私：只存哈希，消息 ID 里内嵌的号码不落库。

function recordBotMessage(conversationHash, mark) {
  if (!mark.messageId && !mark.body?.trim()) return;
  database.prepare('INSERT INTO bot_messages (conversation_hash, message_id_hash, body_hash, created_at) VALUES (?, ?, ?, ?)')
    .run(conversationHash, mark.messageId ? anonymousHash(mark.messageId) : null, mark.body?.trim() ? anonymousHash(mark.body.trim()) : null, new Date().toISOString());
}

/** 返回「这条 fromMe 消息是不是系统发的」判定函数；查询失败时返回 null，调用方跳过真人判定（宁可保守）。 */
function botMessageMatcher(conversationHash) {
  try {
    const since = new Date(Date.now() - 48 * 3_600_000).toISOString();
    const rows = database.prepare('SELECT message_id_hash, body_hash FROM bot_messages WHERE conversation_hash = ? AND created_at >= ?').all(conversationHash, since);
    const ids = new Set(rows.map((row) => row.message_id_hash).filter(Boolean));
    const bodies = new Set(rows.map((row) => row.body_hash).filter(Boolean));
    return (message) => (Boolean(message.id) && ids.has(anonymousHash(message.id))) || bodies.has(anonymousHash(message.body.trim()));
  } catch {
    return null;
  }
}

/** 记录最近一次真人回复时间（只前移不后退）；到点的兜底任务据此收手。 */
function markHumanReply(conversationHash, at) {
  const iso = at.toISOString();
  const now = new Date().toISOString();
  database.prepare(`INSERT INTO human_reply_state (conversation_hash, last_human_at, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(conversation_hash) DO UPDATE SET last_human_at = MAX(last_human_at, excluded.last_human_at), updated_at = excluded.updated_at`)
    .run(conversationHash, iso, now);
}

function lastHumanReplyAt(conversationHash) {
  const row = database.prepare('SELECT last_human_at FROM human_reply_state WHERE conversation_hash = ?').get(conversationHash);
  const parsed = row ? Date.parse(row.last_human_at) : NaN;
  return Number.isFinite(parsed) ? parsed : null;
}

// ---- 自动回复引擎 ----

const pendingReplyJobs = new Map();

function timingPlan(conversationHash) {
  const row = database.prepare('SELECT last_success_at FROM reply_timing_state WHERE conversation_hash = ?').get(conversationHash);
  const lastSuccess = row ? Date.parse(row.last_success_at) : NaN;
  return replyDelayPlan(Number.isFinite(lastSuccess) ? lastSuccess : undefined);
}

function updateReplyJob(jobId, status, { typingMs = null, failureCode = null } = {}) {
  database.prepare('UPDATE reply_jobs SET status = ?, typing_ms = ?, failure_code = ?, completed_at = ? WHERE job_id = ?')
    .run(status, typingMs, failureCode, new Date().toISOString(), jobId);
}

/** 记录一次成功的主动发送时间（热对话判定用）；跟进发出后也要记，客户随即回复时按热对话节奏接上。 */
function markConversationSuccess(conversationHash) {
  const now = new Date().toISOString();
  database.prepare('INSERT INTO reply_timing_state (conversation_hash, last_success_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(conversation_hash) DO UPDATE SET last_success_at = excluded.last_success_at, updated_at = excluded.updated_at')
    .run(conversationHash, now, now);
}

// ---- 防对话循环（对面也是机器人时不能无限对聊烧 token）----

/** 会话静默：疑似机器人对聊 / 复读时挂起 24 小时，静默期内来消息不排任务。 */
function silenceConversation(conversationHash, reason) {
  const now = new Date().toISOString();
  const until = new Date(Date.now() + loopSilenceMs).toISOString();
  recordProcessing('LOOP_GUARD', reason, { detail: `Conversation silenced until ${until}.` });
  database.prepare('INSERT INTO conversation_guard (conversation_hash, quick_rounds, quick_counted_at, silenced_until, updated_at) VALUES (?, 0, NULL, ?, ?) ON CONFLICT(conversation_hash) DO UPDATE SET quick_rounds = 0, quick_counted_at = NULL, silenced_until = excluded.silenced_until, updated_at = excluded.updated_at')
    .run(conversationHash, until, now);
}

/**
 * webhook 入口的三道防循环检查（ISO 字符串按字典序比较即时间序）：
 * ① 静默期内不排任务；② 秒回连击 —— 我方发出后 <20s 收到回复计一击（同次发送多条只记一击，
 * 慢回复清零），连续 6 击判定对面是机器人并静默 24h；③ 单会话频控硬闸（1h 15 条 / 24h 30 条）。
 * dryRun（模拟器）只判定不落库。命中返回 { outcome, detail }，放行返回 null。
 */
function conversationLoopGuard(conversationHash, inboundAtMs, { mutate = true } = {}) {
  const guard = database.prepare('SELECT quick_rounds, quick_counted_at, silenced_until FROM conversation_guard WHERE conversation_hash = ?').get(conversationHash);
  if (guard?.silenced_until && Date.parse(guard.silenced_until) > Date.now()) {
    return { outcome: 'IGNORED_SILENCED', detail: 'Conversation is silenced by the loop guard.' };
  }
  const timing = database.prepare('SELECT last_success_at FROM reply_timing_state WHERE conversation_hash = ?').get(conversationHash);
  const lastSuccessAtMs = timing ? Date.parse(timing.last_success_at) : NaN;
  const strikes = updateQuickReplyStrikes({
    quickRounds: guard?.quick_rounds ?? 0,
    quickCountedAtMs: guard?.quick_counted_at ? Date.parse(guard.quick_counted_at) : null,
    lastSuccessAtMs: Number.isFinite(lastSuccessAtMs) ? lastSuccessAtMs : null,
    inboundAtMs,
  });
  if (strikes.tripped) {
    if (mutate) silenceConversation(conversationHash, 'BOT_SUSPECTED');
    return { outcome: 'IGNORED_BOT_SUSPECTED', detail: 'Six consecutive instant replies; the peer looks like a bot. Silenced for 24h.' };
  }
  if (mutate && strikes.changed) {
    const now = new Date().toISOString();
    database.prepare('INSERT INTO conversation_guard (conversation_hash, quick_rounds, quick_counted_at, silenced_until, updated_at) VALUES (?, ?, ?, NULL, ?) ON CONFLICT(conversation_hash) DO UPDATE SET quick_rounds = excluded.quick_rounds, quick_counted_at = excluded.quick_counted_at, updated_at = excluded.updated_at')
      .run(conversationHash, strikes.quickRounds, strikes.quickCountedAtMs === null ? null : new Date(strikes.quickCountedAtMs).toISOString(), now);
  }
  const daySince = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const sent = database.prepare("SELECT created_at FROM reply_jobs WHERE conversation_hash = ? AND status = 'SENT' AND created_at >= ?").all(conversationHash, daySince);
  if (sent.length >= conversationReplyDailyCap) return { outcome: 'IGNORED_LOOP_GUARDED', detail: `Conversation hit the 24h auto-reply cap (${conversationReplyDailyCap}).` };
  const hourSince = new Date(Date.now() - 3_600_000).toISOString();
  if (sent.filter((row) => row.created_at >= hourSince).length >= conversationReplyHourlyCap) {
    return { outcome: 'IGNORED_LOOP_GUARDED', detail: `Conversation hit the hourly auto-reply cap (${conversationReplyHourlyCap}).` };
  }
  return null;
}

async function readConversationMessages(sessionName, chatId, incomingMessage) {
  const recent = await readChatMessages(sessionName, chatId, contextLimit);
  if (!recent.some((message) => message.id === incomingMessage.id)) {
    recent.push({ id: incomingMessage.id, timestamp: toSeconds(incomingMessage.timestamp) || Math.floor(Date.now() / 1000), fromMe: false, body: incomingMessage.body });
  }
  const usable = recent.sort((left, right) => left.timestamp - right.timestamp).slice(-contextLimit);
  if (!usable.length) throw new Error('CONTEXT_READ_FAILED');
  return usable;
}

// ---- 不自动回复的号码（老客户白名单） ----
// 名单上的会话：webhook 收信即忽略（IGNORED_EXCLUDED_CONTACT）、回复任务到点再查一次（EXCLUDED_CONTACT）、
// 自动跟进跳过。@lid 隐藏号码会话先按会话 ID 比；名单里有手填号码时才去 WAHA 换号码（带缓存），
// 换不到当作不在名单、照常回复——宁可不漏新询盘。webhook 那一道只做本地查询，不等 WAHA。

const lidPhoneCache = new Map();
const lidHitTtlMs = 24 * 3_600_000;
const lidMissTtlMs = 10 * 60_000;
const exclusionImportResolveBudgetMs = 20_000;
const exclusionImportConcurrency = 6;
const exclusionCandidatePages = 10;

async function resolveChatPhone(sessionName, chatId) {
  const direct = phoneFromChatId(chatId);
  if (direct || !isLidChatId(chatId)) return direct;
  const key = `${sessionName}|${chatId.toLowerCase()}`;
  const cached = lidPhoneCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.phone;
  const phone = await phoneForLid(sessionName, chatId.replace(/@lid$/i, ''));
  if (lidPhoneCache.size >= 5_000) lidPhoneCache.delete(lidPhoneCache.keys().next().value);
  lidPhoneCache.set(key, { phone, expiresAt: Date.now() + (phone ? lidHitTtlMs : lidMissTtlMs) });
  return phone;
}

function exclusionKeys() {
  return database.prepare('SELECT phone, chat_id AS chatId FROM reply_exclusions').all();
}

/** 只查本地：会话 ID 或 @c.us 号码命中（webhook 用，不等 WAHA）。 */
function isExcludedLocally(chatId) {
  const direct = phoneFromChatId(chatId);
  return Boolean(database.prepare('SELECT id FROM reply_exclusions WHERE chat_id = ? OR (? IS NOT NULL AND phone = ?) LIMIT 1')
    .get(String(chatId).toLowerCase(), direct ?? null, direct ?? null));
}

/** 完整判定：本地没命中的 @lid 会话，名单里有手填号码时去 WAHA 换号码再比；命中就把会话 ID 回填。 */
async function isChatExcluded(sessionName, chatId) {
  if (isExcludedLocally(chatId)) return true;
  if (!isLidChatId(chatId)) return false;
  if (!database.prepare('SELECT id FROM reply_exclusions WHERE chat_id IS NULL LIMIT 1').get()) return false;
  const phone = await resolveChatPhone(sessionName, chatId);
  if (!phone) return false;
  const hit = database.prepare('SELECT id, chat_id AS chatId FROM reply_exclusions WHERE phone = ?').get(phone);
  if (!hit) return false;
  if (!hit.chatId) {
    try { database.prepare('UPDATE reply_exclusions SET chat_id = ? WHERE id = ?').run(chatId.toLowerCase(), hit.id); } catch { /* 同一会话 ID 已被别的条目占用，不影响判定 */ }
  }
  return true;
}

function exclusionList() {
  return database.prepare('SELECT id, phone, chat_id AS chatId, note, source, created_at AS createdAt FROM reply_exclusions ORDER BY created_at DESC').all();
}

async function resolvePhonesWithBudget(sessionName, chatIds) {
  const phones = new Map();
  const deadline = Date.now() + exclusionImportResolveBudgetMs;
  const queue = chatIds.filter((chatId) => isLidChatId(chatId));
  const worker = async () => {
    for (let chatId = queue.shift(); chatId !== undefined && Date.now() < deadline; chatId = queue.shift()) {
      const phone = await resolveChatPhone(sessionName, chatId);
      if (phone) phones.set(chatId, phone);
    }
  };
  await Promise.all(Array.from({ length: exclusionImportConcurrency }, worker));
  return phones;
}

/** 追加名单：{ text } 手填号码，或 { chats: [{ chatId, note }] } 从现有会话导入。已在名单的静默跳过。 */
async function addExclusions(body) {
  let rows = [];
  let invalid = [];
  if (typeof body?.text === 'string') {
    const parsed = parseExclusionLines(body.text.slice(0, 200_000));
    invalid = parsed.invalid;
    rows = parsed.entries.map((entry) => ({ phone: entry.phone, chatId: null, note: entry.note, source: 'manual' }));
  } else if (Array.isArray(body?.chats)) {
    const seen = new Set();
    const chats = body.chats.slice(0, exclusionMaxEntries)
      .map((chat) => ({ chatId: String(chat?.chatId ?? '').toLowerCase().slice(0, 120), note: text(chat?.note ?? '', exclusionNoteMax).trim() }))
      .filter((chat) => isPrivateChatId(chat.chatId) && !seen.has(chat.chatId) && seen.add(chat.chatId));
    const session = chats.some((chat) => isLidChatId(chat.chatId)) ? (await sessionStatus().catch(() => null))?.current : null;
    const lidPhones = session ? await resolvePhonesWithBudget(session.name, chats.map((chat) => chat.chatId)).catch(() => new Map()) : new Map();
    // @lid 换出来的号码已在名单里（手填过，或同批的 @c.us 会话）：只记会话 ID，别让号码唯一索引吞掉整行
    const seenPhones = new Set(exclusionKeys().map((entry) => entry.phone).filter(Boolean));
    for (const chat of chats) { const direct = phoneFromChatId(chat.chatId); if (direct) seenPhones.add(direct); }
    rows = chats.map((chat) => {
      const direct = phoneFromChatId(chat.chatId);
      if (direct) return { phone: direct, chatId: chat.chatId, note: chat.note, source: 'chats' };
      const resolved = lidPhones.get(chat.chatId);
      const keepPhone = resolved !== undefined && !seenPhones.has(resolved);
      if (resolved) seenPhones.add(resolved);
      return { phone: keepPhone ? resolved : null, chatId: chat.chatId, note: chat.note, source: 'chats' };
    });
  } else {
    throw new Error('没有可添加的号码');
  }
  const room = Math.max(0, exclusionMaxEntries - database.prepare('SELECT COUNT(*) AS total FROM reply_exclusions').get().total);
  const accepted = rows.slice(0, room);
  const insert = database.prepare('INSERT OR IGNORE INTO reply_exclusions (id, phone, chat_id, note, source, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  let added = 0;
  const now = new Date().toISOString();
  for (const row of accepted) added += Number(insert.run(randomUUID(), row.phone, row.chatId, row.note, row.source, now).changes);
  return { added, duplicates: accepted.length - added, invalid, overLimit: rows.length - accepted.length };
}

/** 一键导入的候选：现有私聊（最多 1000 个，最近活跃在前），只列联系人与最后活跃时间，标出已在名单的。 */
async function exclusionCandidates() {
  const session = (await sessionStatus())?.current;
  if (!session || session.status !== 'WORKING') throw new Error('WhatsApp 会话未连接，读不到现有会话');
  const entries = exclusionKeys();
  const candidates = [];
  for (let page = 0; page < exclusionCandidatePages; page += 1) {
    const chats = await chatsOverview(session.name, 100, page * 100);
    for (const chat of chats) {
      if (!isPrivateChatId(chat?.id)) continue;
      const phone = phoneFromChatId(chat.id) ?? null;
      candidates.push({
        chatId: chat.id,
        name: typeof chat.name === 'string' && chat.name.trim() && chat.name !== chat.id ? chat.name.trim().slice(0, exclusionNoteMax) : null,
        phone,
        lastAt: toSeconds(chat.lastMessage?.timestamp),
        excluded: exclusionMatches(entries, chat.id, phone ?? undefined),
      });
    }
    if (chats.length < 100) break;
  }
  return candidates.sort((left, right) => right.lastAt - left.lastAt);
}

async function runReplyJob(job) {
  pendingReplyJobs.delete(job.jobId);
  database.prepare('UPDATE reply_jobs SET status = ? WHERE job_id = ?').run('RUNNING', job.jobId);
  const settings = getSettings();
  if (!settings.globalAutoReplyEnabled && !settings.autoReplyEnabled) return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'DISABLED' });
  if (!settings.globalAutoReplyEnabled && !isWithinSchedule(settings.weeklySchedule, settings.timezone)) return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'OUTSIDE_SCHEDULE' });
  // 等待期间号码可能刚被加进白名单；@lid 会话在这里才去 WAHA 换号码比对
  if (await isChatExcluded(job.sessionName, job.chatId).catch(() => false)) {
    recordProcessing('REPLY_JOB', 'EXCLUDED_CONTACT', { detail: 'Contact is on the no-auto-reply list.' });
    return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'EXCLUDED_CONTACT' });
  }

  // 日预算保险丝：滚动 24 小时 AI 调用达到上限后不再调 AI，改发默认话术
  let useAi = aiConfigured(settings);
  if (useAi) {
    const budget = aiBudgetExhausted();
    if (budget) {
      useAi = false;
      recordProcessing('REPLY_JOB', 'AI_BUDGET_EXHAUSTED', { detail: `24h reply AI calls reached ${budget} (REPLY_AI_DAILY_LIMIT); falling back to the default reply.` });
    }
  }
  const assets = assetList();
  let reply = settings.defaultReply.trim();
  let replySource = 'DEFAULT_REPLY';
  let chosenAssetIndex;

  // 上下文只取一次：AI 生成与真人查重共用（不配 AI 也要读，否则查重失明）
  let recent = [];
  let contextOk = true;
  try {
    recent = await readConversationMessages(job.sessionName, job.chatId, job.incomingMessage);
  } catch {
    contextOk = false;
    if (useAi) {
      // 读不到上下文就不回：宁可漏回一条，也不要发出一条不知所云的回复
      recordProcessing('REPLY_JOB', 'CONTEXT_ERROR', { detail: 'CONTEXT_READ_FAILED' });
      return updateReplyJob(job.jobId, 'FAILED', { failureCode: 'CONTEXT_READ_FAILED' });
    }
  }

  // 防循环·复读检测：对方最近 4 条消息正文完全相同（简陋 bot 的典型行为），静默 24 小时
  if (contextOk && hasRepeatedInbound(recent)) {
    silenceConversation(job.conversationHash, 'REPEATED_INBOUND');
    return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'REPEATED_INBOUND' });
  }

  // 真人查重（第一道）：这条消息之后我方已有任何回复就收手；顺带刷新真人接管时间戳。
  // 判定表读不到时跳过整段（宁可保守多答一句，也不能因为判定挂了导致漏回）。
  const incomingTimestamp = toSeconds(job.incomingMessage.timestamp);
  if (contextOk) {
    const isBot = botMessageMatcher(job.conversationHash);
    if (isBot) {
      const fromMe = recent.filter((message) => message.fromMe);
      const humanTimestamps = fromMe.filter((message) => !isBot(message)).map((message) => message.timestamp).filter(Boolean);
      if (humanTimestamps.length) markHumanReply(job.conversationHash, new Date(Math.max(...humanTimestamps) * 1000));
      const latecomers = fromMe.filter((message) => message.timestamp > incomingTimestamp);
      if (latecomers.length) {
        const humanLate = latecomers.some((message) => !isBot(message));
        return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: humanLate ? 'HUMAN_REPLIED' : 'ALREADY_ANSWERED' });
      }
    }
  }

  if (useAi) {
    const conversation = recent.map((message) => ({ role: message.fromMe ? 'assistant' : 'user', content: message.body }));
    const system = buildSystemPrompt(settings, knowledgeContext(settings), [assetPromptSection(assets)]);
    const generated = await generateAiReplyWithRetry(settings, system, conversation, 'REPLY_JOB');
    if (generated) {
      // 剥离素材标记：正文照发，标记指到的素材在正文之后跟着发出去
      const extracted = extractAssetMarkers(generated, assets.length);
      reply = extracted.text;
      chosenAssetIndex = extracted.index;
      replySource = 'AI_REPLY';
    } else if (reply) {
      // AI 失败时退回默认话术：一句「收到，稍后详细回复」也比沉默强；没配默认话术才真正放弃
      recordProcessing('REPLY_JOB', 'AI_FALLBACK', { detail: 'AI failed; sending default reply instead.' });
    } else {
      return updateReplyJob(job.jobId, 'FAILED', { failureCode: 'AI_REQUEST_FAILED' });
    }
  }
  // 编号按构建提示词时捕获的列表取，任务执行期间素材增删不会串位
  const chosenAsset = chosenAssetIndex ? getAsset(assets[chosenAssetIndex - 1]?.id ?? '') : null;
  if (!reply && !chosenAsset) return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'NO_REPLY_TEXT' });

  const typingMs = reply ? typingDurationMs(reply) : 0;
  try {
    if (reply) {
      try { await setChatPresence(job.sessionName, job.chatId, 'typing'); } catch { recordProcessing('REPLY_JOB', 'TYPING_ERROR', { detail: 'PRESENCE_START_FAILED' }); }
      await wait(typingMs);
    }
    // 真人查重（第二道，临门一脚）：AI 生成 + 打字模拟耗时不短，真人可能刚好赶在这期间回了。
    // 发送前最后看一眼，有任何比来信新的 fromMe 就收手 —— 「我刚回完它跟着又来一句」就死在这里。
    try {
      const freshest = await readChatMessages(job.sessionName, job.chatId, 5);
      if (freshest.some((message) => message.fromMe && message.timestamp > incomingTimestamp)) {
        return updateReplyJob(job.jobId, 'CANCELLED', { typingMs, failureCode: 'HUMAN_REPLIED' });
      }
    } catch { /* 查不到就照发，别把兜底弄丢 */ }
    if (reply) {
      const sent = await sendText(job.sessionName, job.chatId, reply, job.incomingMessage.id);
      recordBotMessage(job.conversationHash, { messageId: extractWahaMessageId(sent), body: reply });
    }
    // 素材在正文之后单独一条发出，失败不影响任务结果
    if (chosenAsset) await sendAssetWithGuards(job.sessionName, job.chatId, job.conversationHash, chosenAsset, 'reply', 'REPLY_JOB');
    markConversationSuccess(job.conversationHash);
    recordProcessing('REPLY_JOB', 'REPLIED', { detail: replySource });
    return updateReplyJob(job.jobId, 'SENT', { typingMs });
  } catch (error) {
    recordProcessing('REPLY_JOB', 'SEND_ERROR', { detail: scrubIdentifiers(error?.message || error, 120) });
    return updateReplyJob(job.jobId, 'FAILED', { typingMs, failureCode: 'SEND_FAILED' });
  } finally {
    try { await setChatPresence(job.sessionName, job.chatId, 'paused'); } catch { recordProcessing('REPLY_JOB', 'TYPING_ERROR', { detail: 'PRESENCE_STOP_FAILED' }); }
  }
}

/**
 * 排一个回复任务。真人接管窗口内的会话不按冷热延迟秒回，而是等「兜底分钟数」——
 * 把先手让给真人，到点后 runReplyJob 会再查一次，真人已回就取消。
 */
function scheduleReplyJob(sessionName, payload, settings) {
  const conversationHash = anonymousHash(`${sessionName}:${payload.from}`);
  const takeoverMs = settings.humanTakeoverMinutes * 60_000;
  const lastHuman = takeoverMs > 0 ? lastHumanReplyAt(conversationHash) : null;
  const humanActive = lastHuman !== null && Date.now() - lastHuman < takeoverMs;
  const plan = humanActive
    ? { hot: false, delayMs: settings.humanFallbackMinutes * 60_000 + randomInteger(0, 60_000) }
    : timingPlan(conversationHash);
  const jobId = randomUUID();
  const now = new Date();
  database.prepare('INSERT INTO reply_jobs (job_id, conversation_hash, status, delay_ms, created_at, scheduled_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(jobId, conversationHash, 'QUEUED', plan.delayMs, now.toISOString(), new Date(now.getTime() + plan.delayMs).toISOString());
  const job = { jobId, conversationHash, sessionName, chatId: payload.from, incomingMessage: { id: payload.id, timestamp: payload.timestamp, body: payload.body.trim() } };
  const timer = setTimeout(() => {
    void runReplyJob(job).catch(() => {
      recordProcessing('REPLY_JOB', 'INTERNAL_ERROR', { detail: 'REPLY_JOB_FAILED' });
      updateReplyJob(jobId, 'FAILED', { failureCode: 'REPLY_JOB_FAILED' });
    });
  }, plan.delayMs);
  pendingReplyJobs.set(jobId, timer);
  recordProcessing('REPLY_JOB', 'QUEUED', { detail: humanActive ? 'HUMAN_WAIT_DELAY' : plan.hot ? 'HOT_DELAY' : 'COLD_DELAY' });
  return { jobId, plan };
}

async function processWebhookEvent(event, { dryRun = false } = {}) {
  const payload = event?.payload;
  const sessionName = typeof event?.session === 'string' ? event.session.slice(0, 100) : null;
  const messageId = typeof payload?.id === 'string' ? payload.id.slice(0, 500) : null;
  const ignored = (outcome, detail) => {
    recordProcessing('WEBHOOK_MESSAGE', outcome, { detail });
    return { accepted: true, outcome };
  };

  if (event?.event !== 'message' || !payload || !sessionName) return ignored('IGNORED_NOT_MESSAGE', 'Only signed WAHA message events are considered.');
  if (payload.fromMe !== false) return ignored('IGNORED_SELF', 'Outgoing or unverified-origin messages are never auto-replied.');
  if (payload.source === 'status' || payload.isGroup === true || !isPrivateChatId(payload.from) || /@g\.us$/i.test(payload.to || '')) return ignored('IGNORED_NON_PRIVATE', 'Groups, statuses, and non-private sources are ignored.');
  if (payload.hasMedia === true || payload.media || typeof payload.body !== 'string' || !payload.body.trim()) return ignored('IGNORED_NON_TEXT', 'Media and empty/non-text messages are ignored.');
  if (!messageId) return ignored('IGNORED_NO_MESSAGE_ID', 'Message events without an identifier are ignored for safe de-duplication.');

  if (!claimDedupe(anonymousHash(`${sessionName}:${messageId}`), null, null)) return ignored('IGNORED_DUPLICATE', 'Duplicate webhook delivery ignored.');
  if (isExcludedLocally(payload.from)) return ignored('IGNORED_EXCLUDED_CONTACT', 'Contact is on the no-auto-reply list (old customer).');
  const settings = getSettings();
  if (!settings.globalAutoReplyEnabled && !settings.autoReplyEnabled) return ignored('IGNORED_DISABLED', 'Auto-reply switches are off.');
  if (!settings.globalAutoReplyEnabled && !isWithinSchedule(settings.weeklySchedule, settings.timezone)) return ignored('IGNORED_OUTSIDE_SCHEDULE', `Outside configured ${settings.timezone} schedule.`);

  // 防对话循环：静默期 → 秒回连击判机器人 → 单会话频控硬闸（模拟器只判定不落库）
  const guarded = conversationLoopGuard(
    anonymousHash(`${sessionName}:${payload.from}`),
    (toSeconds(payload.timestamp) || Math.floor(Date.now() / 1000)) * 1000,
    { mutate: !dryRun },
  );
  if (guarded) return ignored(guarded.outcome, guarded.detail);

  if (dryRun) {
    const plan = timingPlan(anonymousHash(`${sessionName}:${payload.from}`));
    return { accepted: true, outcome: 'SIMULATED_QUEUED', hot: plan.hot, delayMs: plan.delayMs, dryRun: true };
  }
  const queued = scheduleReplyJob(sessionName, payload, settings);
  return { accepted: true, outcome: 'QUEUED', jobId: queued.jobId };
}

// ---- 自动跟进引擎 ----
// 扫描制而不是定时器制：每 15 分钟用 WAHA 的会话总览现算「我方最后发言且静默超过
// 步骤间隔」的会话。重启零损失，天然幂等。只跟进本面板此前成功自动回复过的会话
// （reply_timing_state 里有记录的），朋友家人的日常私聊不会被莫名「跟进」。

const followUpSweepIntervalMs = 15 * 60_000;
const followUpSweepStartDelayMs = 2 * 60_000;
const followUpOverviewLimit = 200;
let followUpRunning = false;

function getFollowUpRules() {
  const row = database.prepare('SELECT enabled, steps, daily_cap, updated_at FROM follow_up_rules WHERE id = 1').get();
  let steps = [];
  try {
    steps = normalizeFollowUpSteps(JSON.parse(row?.steps || '[]'), new Set(assetList().map((asset) => asset.id)));
  } catch {
    steps = [];
  }
  return { enabled: Boolean(row?.enabled), steps, dailyCap: row?.daily_cap ?? followUpDailyCapDefault, updatedAt: row?.updated_at ?? null };
}

/** 最近 24 小时每条成功发出的时间（毫秒）：今天几条 / 最近 60 分钟几条 / 滚动 24 小时几条都从这里数 */
function recentFollowUpSentTimes(nowMs = Date.now()) {
  const since = new Date(nowMs - 24 * 3_600_000).toISOString();
  return database.prepare("SELECT created_at FROM follow_up_sends WHERE status = 'sent' AND created_at >= ?").all(since)
    .map((row) => Date.parse(row.created_at)).filter(Number.isFinite);
}

/** 回滚开关：.env 里 WA_FOLLOWUP_PACING=off 回到旧节奏 */
const followUpPacingFromEnv = () => followUpPacingOn(process.env.WA_FOLLOWUP_PACING);
/** 每天开始时间的种子：本机暗号算出来的，每台机器不同（几台机器不会同一分钟开始） */
const followUpStartSeed = () => anonymousHash('follow-up-start-minute').slice(0, 16);

/** 现在的时段 + 今天 / 最近一小时 / 24 小时各发了几条 */
function followUpPacingState(settings, nowMs = Date.now()) {
  const pacing = followUpPacingFromEnv();
  const window = followUpWindowState({ timeZone: settings.timezone, seed: followUpStartSeed(), pacing, now: new Date(nowMs) });
  const counts = followUpSendCounts(recentFollowUpSentTimes(nowMs), { nowMs, dayStartMs: window.clock?.dayStartMs ?? null });
  return { pacing, window, counts };
}

function followUpView() {
  const rules = getFollowUpRules();
  const recentSends = database.prepare('SELECT id, step_index, source, status, error, created_at FROM follow_up_sends ORDER BY id DESC LIMIT 10').all().map((row) => ({
    id: row.id,
    stepIndex: row.step_index,
    source: row.source,
    status: row.status,
    error: row.error,
    createdAt: row.created_at,
  }));
  const settings = getSettings();
  const { pacing, window, counts } = followUpPacingState(settings);
  // 状态行（v1.4.0）：新节奏开着时写「今天已发 N / M 条 · 今天 9:47 开始发…」；回滚开关关掉时界面照旧写「近 24 小时已发」
  const pacingView = pacing
    ? { sentToday: counts.today, startLabel: followUpMinuteLabel(window.startMinute), hourlyCap: followUpHourlyCap(rules.dailyCap), phase: window.phase, timeZone: settings.timezone }
    : null;
  return {
    ...rules,
    sentLast24h: counts.last24h,
    pacing: pacingView,
    statusText: pacingView ? followUpPacingStatusText(pacingView, rules.dailyCap, rules.enabled) : null,
    recentSends,
  };
}

function recordFollowUpSend(item, status, error) {
  database.prepare('INSERT INTO follow_up_sends (conversation_hash, step_index, source, status, error, asset_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(item.hash, item.stepIndex, item.step.mode, status, error ? scrubIdentifiers(error) : null, item.step.assetId, new Date().toISOString());
}

/** 扫描前的门禁；「立即扫描一轮」也用它做预检，把拦下的原因直接告诉用户。 */
function followUpGate(rules, settings) {
  if (!rules.enabled) return { ok: false, reason: 'DISABLED' };
  if (!rules.steps.length) return { ok: false, reason: 'NO_STEPS' };
  const { pacing, window, counts } = followUpPacingState(settings);
  // 防封号频控 ①：只在面板时区发——新节奏每天 09:00～10:30 之间随机一个时间开始、22:00 停（回滚开关关掉时 09:00 整）
  if (window.phase === 'bad_tz') return { ok: false, reason: 'BAD_TIMEZONE' };
  if (window.phase === 'before') return { ok: false, reason: 'BEFORE_START', startLabel: followUpMinuteLabel(window.startMinute) };
  if (window.phase === 'after') return { ok: false, reason: 'OUTSIDE_WINDOW' };
  // 防封号频控 ②：每天上限（当地自然日）+ 每小时上限 + 每轮最多 2 条（回滚开关关掉时：滚动 24 小时 + 每轮 5 条）
  const remaining = followUpSweepBudget({ dailyCap: rules.dailyCap, pacing, counts });
  if (remaining <= 0) {
    const dailyLeft = rules.dailyCap - (pacing ? counts.today : counts.last24h);
    return { ok: false, reason: dailyLeft <= 0 ? 'CAP_REACHED' : 'HOURLY_CAP_REACHED' };
  }
  return { ok: true, remaining, pacing };
}

/**
 * 发之前再看一眼会话：取判定那条之后的消息，有新的（客户回了、你自己发了）就不发。
 * 返回 quiet / not_quiet / check_failed；查不到也不发，下一轮再看
 */
async function followUpQuietCheck(sessionName, item) {
  try {
    const since = item.lastMessageAt + 1;
    const response = await waha(`/api/${encodeURIComponent(sessionName)}/chats/${encodeURIComponent(item.chatId)}/messages?limit=5&downloadMedia=false&filter.timestamp.gte=${since}`, { timeoutMs: 20_000 });
    if (!response.ok) return 'check_failed';
    const messages = await response.json();
    if (!Array.isArray(messages)) return 'check_failed';
    return followUpStillQuiet(messages, item.lastMessageAt, item.lastMessageId) ? 'quiet' : 'not_quiet';
  } catch {
    return 'check_failed';
  }
}

/** AI 生成跟进话术；失败返回 null，由调用方退回模板（模板也没有就跳过这条）。 */
async function generateFollowUpText(sessionName, settings, item) {
  try {
    if (!aiConfigured(settings)) return null;
    // 与自动回复共用一个日预算池：用完退回模板，不再烧 token
    if (aiBudgetExhausted()) return null;
    const recent = await readChatMessages(sessionName, item.chatId, contextLimit);
    if (!recent.length) return null;
    const conversation = recent.map((message) => ({ role: message.fromMe ? 'assistant' : 'user', content: message.body }));
    const days = Math.max(1, Math.round(item.step.afterHours / 24));
    const system = buildSystemPrompt(settings, knowledgeContext(settings), [
      `对方已经大约 ${days} 天没有回复。请写一条简短自然、不施压的跟进消息（一到两句）：换个角度提供一点价值，或轻声问一句进展；不要重复此前说过的内容，不要道歉式开场，不要催促。`,
    ]);
    return await generateAiReply(settings, system, conversation);
  } catch (error) {
    recordProcessing('FOLLOW_UP', 'AI_ERROR', { detail: scrubIdentifiers(error?.message || error, 120) });
    return null;
  }
}

/**
 * 发一条跟进。返回 "aborted" 表示发送失败 —— 可能是账号被风控，
 * 立刻中止本轮扫描，不再继续撞。
 */
async function sendFollowUp(sessionName, settings, item) {
  let body = item.step.template.trim();
  if (item.step.mode === 'ai') {
    body = (await generateFollowUpText(sessionName, settings, item)) ?? body;
  }
  if (!body && !item.step.assetId) {
    recordFollowUpSend(item, 'failed', 'NO_TEXT');
    return 'skipped';
  }
  try {
    if (body) {
      const typingMs = typingDurationMs(body);
      try { await setChatPresence(sessionName, item.chatId, 'typing'); } catch { /* 输入状态失败不拦发送 */ }
      await wait(typingMs);
      const sliced = body.slice(0, 4_000);
      const sent = await sendText(sessionName, item.chatId, sliced);
      recordBotMessage(item.hash, { messageId: extractWahaMessageId(sent), body: sliced });
    }
    if (item.step.assetId) {
      const asset = getAsset(item.step.assetId);
      if (asset) await sendAssetWithGuards(sessionName, item.chatId, item.hash, asset, 'follow_up', 'FOLLOW_UP');
    }
    const now = new Date().toISOString();
    database.prepare(`INSERT INTO follow_up_states (conversation_hash, stage, last_step_at, updated_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(conversation_hash) DO UPDATE SET stage = excluded.stage, last_step_at = excluded.last_step_at, updated_at = excluded.updated_at`)
      .run(item.hash, item.stepIndex + 1, now, now);
    markConversationSuccess(item.hash);
    recordFollowUpSend(item, 'sent');
    recordProcessing('FOLLOW_UP', 'SENT', { detail: `step ${item.stepIndex + 1} · ${item.step.mode}` });
    return 'sent';
  } catch (error) {
    recordFollowUpSend(item, 'failed', error?.message || String(error));
    recordProcessing('FOLLOW_UP', 'SEND_ERROR', { detail: scrubIdentifiers(error?.message || error, 120) });
    return 'aborted';
  } finally {
    try { await setChatPresence(sessionName, item.chatId, 'paused'); } catch { /* 忽略 */ }
  }
}

/** 整轮扫描；进程内互斥，上一轮没跑完（同轮里有 90–240 秒的发送间隔）就跳过本轮。 */
async function runFollowUpSweep() {
  if (followUpRunning) return;
  followUpRunning = true;
  try {
    // 顺路清掉过期的机器人消息标记（真人检测只回看 48h，留 7 天余量）
    database.prepare('DELETE FROM bot_messages WHERE created_at < ?').run(new Date(Date.now() - 7 * 24 * 3_600_000).toISOString());
    database.prepare('DELETE FROM ai_calls WHERE created_at < ?').run(new Date(Date.now() - 7 * 24 * 3_600_000).toISOString());
    const rules = getFollowUpRules();
    const settings = getSettings();
    const gate = followUpGate(rules, settings);
    if (!gate.ok) return;
    let remaining = gate.remaining;

    const status = await sessionStatus().catch(() => null);
    const session = status?.current;
    if (!session || session.status !== 'WORKING') return;

    const chats = (await chatsOverview(session.name, followUpOverviewLimit))
      .filter((chat) => isPrivateChatId(chat?.id) && chat.lastMessage);
    if (!chats.length) return;

    const due = [];
    for (const chat of chats) {
      const hash = anonymousHash(`${session.name}:${chat.id}`);
      // 只跟进本面板成功回复过的会话（有 last_success_at 记录），其余私聊一概不动
      if (!database.prepare('SELECT conversation_hash FROM reply_timing_state WHERE conversation_hash = ?').get(hash)) continue;
      const state = database.prepare('SELECT stage, stopped FROM follow_up_states WHERE conversation_hash = ?').get(hash);
      const decision = followUpDecision({
        steps: rules.steps,
        stage: state?.stage ?? 0,
        stopped: Boolean(state?.stopped),
        lastMessageFromMe: chat.lastMessage?.fromMe === true,
        lastMessageAt: toSeconds(chat.lastMessage?.timestamp),
      });
      if (decision.action === 'reset') {
        database.prepare('UPDATE follow_up_states SET stage = 0, updated_at = ? WHERE conversation_hash = ?').run(new Date().toISOString(), hash);
        continue;
      }
      // 白名单（老客户）永远不跟进：哪怕加进名单之前机器人回过
      if (decision.action === 'send' && !(await isChatExcluded(session.name, chat.id).catch(() => false))) {
        due.push({
          chatId: chat.id, hash, stepIndex: decision.stepIndex, step: decision.step,
          lastMessageAt: toSeconds(chat.lastMessage?.timestamp),
          lastMessageId: typeof chat.lastMessage?.id === 'string' ? chat.lastMessage.id : null,
        });
      }
    }

    let waited = false;
    for (const [position, item] of due.entries()) {
      if (remaining <= 0) break;
      // 防封号频控 ③：这一轮真有要发的，先随机等 0～5 分钟，不踩在 15 分钟的整刻度上（回滚开关关掉时不等）
      if (gate.pacing && !waited) {
        waited = true;
        await wait(followUpFirstDelayMs());
      }
      // 判定之后到真发出去中间等了几分钟：发前再看一眼，客户回了或你自己发了就不发
      const quiet = await followUpQuietCheck(session.name, item);
      if (quiet !== 'quiet') {
        recordProcessing('FOLLOW_UP', 'SKIPPED_NOT_QUIET', { detail: quiet });
        continue;
      }
      const sent = await sendFollowUp(session.name, settings, item);
      if (sent === 'aborted') return;
      if (sent === 'sent') remaining -= 1;
      // 防封号频控 ④：同一轮里两条跟进之间等 90–240 秒（真发出去了才等）
      if (sent === 'sent' && remaining > 0 && position < due.length - 1) await wait(followUpSpacingMs());
    }
  } finally {
    followUpRunning = false;
  }
}

// ---- 静态文件 ----

async function serveStatic(res, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.slice(1);
  const safePath = normalize(requested).replace(/^([.]{2}[\\/])+/, '');
  const filePath = join(import.meta.dirname, safePath);
  const extension = extname(filePath);
  const type = extension === '.css' ? 'text/css; charset=utf-8' : extension === '.js' ? 'application/javascript; charset=utf-8' : 'text/html; charset=utf-8';
  try {
    const content = await readFile(filePath);
    res.writeHead(200, { ...securityHeaders, 'Content-Type': type });
    res.end(content);
  } catch {
    json(res, 404, { error: 'Not found' });
  }
}

// ---- 路由 ----

function parseAssetRoute(pathname) {
  const match = pathname.match(/^\/api\/assets\/([0-9a-f-]{36})(\/file)?$/);
  return match ? { id: match[1], file: Boolean(match[2]) } : null;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === 'POST' && url.pathname === '/webhooks/waha') {
      const rawBody = await readBuffer(req, 2_000_000);
      if (!validWebhookSignature(req, rawBody)) {
        recordProcessing('WEBHOOK', 'REJECTED_SIGNATURE', { detail: 'Missing or invalid SHA-512 webhook signature.' });
        return json(res, 401, { error: 'Invalid webhook signature' });
      }
      let event;
      try {
        event = JSON.parse(rawBody.toString('utf8'));
      } catch {
        recordProcessing('WEBHOOK', 'REJECTED_JSON', { detail: 'Signed webhook payload was not valid JSON.' });
        return json(res, 400, { error: 'Invalid webhook payload' });
      }
      return json(res, 200, await processWebhookEvent(event, { dryRun: req.headers['x-panel-dry-run'] === 'true' }));
    }

    if (req.method === 'GET' && url.pathname === '/api/status') return json(res, 200, await sessionStatus());
    if (req.method === 'GET' && url.pathname === '/api/settings') return json(res, 200, { settings: getSettings(), database: databaseStatus(), documents: documentList() });

    if (req.method === 'PUT' && url.pathname === '/api/settings') {
      const body = await readJson(req);
      const settings = {
        autoReplyEnabled: Boolean(body.autoReplyEnabled),
        globalAutoReplyEnabled: Boolean(body.globalAutoReplyEnabled),
        weeklySchedule: normalizeSchedule(body.weeklySchedule),
        defaultReply: text(body.defaultReply),
        persona: text(body.persona),
        systemPrompt: text(body.systemPrompt),
        knowledgeBase: text(body.knowledgeBase, 100_000),
        timezone: 'Asia/Shanghai',
        aiBaseUrl: text(body.aiBaseUrl, 2_000),
        aiModel: text(body.aiModel, 500),
        humanTakeoverMinutes: boundedInteger(body.humanTakeoverMinutes, 0, 1440, 60),
        humanFallbackMinutes: boundedInteger(body.humanFallbackMinutes, 1, 120, 10),
      };
      const now = new Date().toISOString();
      database.prepare('UPDATE settings SET auto_reply_enabled = ?, global_auto_reply_enabled = ?, weekly_schedule = ?, default_reply = ?, persona = ?, system_prompt = ?, knowledge_base = ?, timezone = ?, ai_base_url = ?, ai_model = ?, human_takeover_minutes = ?, human_fallback_minutes = ?, updated_at = ? WHERE id = 1')
        .run(Number(settings.autoReplyEnabled), Number(settings.globalAutoReplyEnabled), JSON.stringify(settings.weeklySchedule), settings.defaultReply, settings.persona, settings.systemPrompt, settings.knowledgeBase, settings.timezone, settings.aiBaseUrl, settings.aiModel, settings.humanTakeoverMinutes, settings.humanFallbackMinutes, now);
      if (typeof body.aiApiKey === 'string' && body.aiApiKey.length > 0) {
        database.prepare('INSERT INTO secret_settings (name, encrypted_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET encrypted_value = excluded.encrypted_value, updated_at = excluded.updated_at')
          .run('ai_api_key', encrypt(body.aiApiKey), now);
      }
      if (body.clearAiApiKey === true) database.prepare('DELETE FROM secret_settings WHERE name = ?').run('ai_api_key');
      recordProcessing('SETTINGS_SAVED', 'SUCCESS', { detail: 'Local auto-reply settings updated; no WhatsApp action executed.' });
      return json(res, 200, { settings: getSettings(), database: databaseStatus(), documents: documentList() });
    }

    if (req.method === 'PUT' && url.pathname === '/api/settings/global-auto-reply') {
      const body = await readJson(req);
      const enabled = body.enabled === true;
      database.prepare('UPDATE settings SET global_auto_reply_enabled = ?, updated_at = ? WHERE id = 1').run(Number(enabled), new Date().toISOString());
      recordProcessing('SETTINGS_SAVED', 'SUCCESS', { detail: enabled ? 'Global all-day auto-reply enabled locally.' : 'Global all-day auto-reply disabled locally.' });
      return json(res, 200, { settings: getSettings(), database: databaseStatus(), documents: documentList() });
    }

    // ---- 知识文件 ----

    if (req.method === 'GET' && url.pathname === '/api/knowledge/documents') return json(res, 200, { documents: documentList() });

    if (req.method === 'POST' && url.pathname === '/api/knowledge/documents') {
      const filename = decodeURIComponent(req.headers['x-file-name'] || '');
      if (!/\.(txt|md)$/i.test(filename)) return json(res, 415, { error: 'Only .txt and .md files are supported' });
      const content = await readBuffer(req);
      if (content.length === 0) return json(res, 400, { error: 'The file is empty' });
      const now = new Date().toISOString();
      database.prepare('INSERT INTO knowledge_documents (filename, mime_type, content, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(filename.slice(0, 255), 'text/plain; charset=utf-8', content, content.length, now);
      recordProcessing('KNOWLEDGE_DOCUMENT_UPLOADED', 'SUCCESS', { detail: `Stored local document: ${filename.slice(0, 120)}` });
      return json(res, 201, { documents: documentList() });
    }

    const documentId = parseDocumentId(url.pathname);
    if (req.method === 'GET' && documentId) {
      const document = database.prepare('SELECT filename, mime_type, content FROM knowledge_documents WHERE id = ?').get(documentId);
      if (!document) return json(res, 404, { error: 'Document not found' });
      res.writeHead(200, { ...securityHeaders, 'Content-Type': document.mime_type });
      return res.end(document.content);
    }

    if (req.method === 'DELETE' && documentId) {
      const document = database.prepare('SELECT filename FROM knowledge_documents WHERE id = ?').get(documentId);
      if (!document) return json(res, 404, { error: 'Document not found' });
      database.prepare('DELETE FROM knowledge_documents WHERE id = ?').run(documentId);
      recordProcessing('KNOWLEDGE_DOCUMENT_DELETED', 'SUCCESS', { detail: `Deleted local document: ${document.filename.slice(0, 120)}` });
      return json(res, 200, { documents: documentList() });
    }

    // ---- 素材库 ----

    if (req.method === 'GET' && url.pathname === '/api/assets') return json(res, 200, { assets: assetList() });

    if (req.method === 'POST' && url.pathname === '/api/assets/file') {
      const filename = decodeURIComponent(req.headers['x-file-name'] || '');
      const mime = assetMimeForFilename(filename);
      if (!mime) return json(res, 415, { error: '仅支持 PDF / JPG / PNG / WebP / MP4 文件。' });
      let content;
      try {
        content = await readBuffer(req, assetMaxBytes);
      } catch {
        return json(res, 413, { error: `素材不能超过 ${Math.round(assetMaxBytes / 1_000_000)} MB。` });
      }
      if (content.length === 0) return json(res, 400, { error: '文件是空的。' });
      const name = text(decodeURIComponent(req.headers['x-asset-name'] || ''), assetNameMax).trim() || filename.slice(0, assetNameMax);
      const description = text(decodeURIComponent(req.headers['x-asset-description'] || ''), assetDescriptionMax).trim();
      const now = new Date().toISOString();
      database.prepare('INSERT INTO assets (id, name, description, kind, filename, mime, size_bytes, content, send_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), name, description, 'upload', filename.slice(0, 255), mime, content.length, content, 'file', now, now);
      recordProcessing('ASSET_ADDED', 'SUCCESS', { detail: `upload · ${Math.ceil(content.length / 1024)} KB` });
      return json(res, 201, { assets: assetList() });
    }

    if (req.method === 'POST' && url.pathname === '/api/assets/url') {
      const body = await readJson(req);
      const name = text(body.name, assetNameMax).trim();
      if (!name) return json(res, 400, { error: '请先填素材名称。' });
      const externalUrl = text(body.externalUrl, 2_000).trim();
      let parsed;
      try { parsed = new URL(externalUrl); } catch { parsed = null; }
      if (!parsed || !/^https?:$/.test(parsed.protocol)) return json(res, 400, { error: '请填写完整的链接（含 https://）。' });
      const sendMode = body.sendMode === 'file' ? 'file' : 'link';
      const now = new Date().toISOString();
      database.prepare('INSERT INTO assets (id, name, description, kind, external_url, send_mode, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), name, text(body.description, assetDescriptionMax).trim(), 'url', externalUrl, sendMode, now, now);
      recordProcessing('ASSET_ADDED', 'SUCCESS', { detail: `url · ${sendMode}` });
      return json(res, 201, { assets: assetList() });
    }

    const assetRoute = parseAssetRoute(url.pathname);
    if (assetRoute) {
      const asset = getAsset(assetRoute.id);
      if (!asset) return json(res, 404, { error: '素材不存在，可能已被删除。' });
      if (req.method === 'GET' && assetRoute.file) {
        if (asset.kind !== 'upload' || !asset.content) return json(res, 404, { error: '链接素材没有本地文件，请直接打开外部链接。' });
        res.writeHead(200, { ...securityHeaders, 'Content-Type': asset.mime || 'application/octet-stream', 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(asset.filename || 'file')}` });
        return res.end(asset.content);
      }
      if (req.method === 'PATCH' && !assetRoute.file) {
        const body = await readJson(req);
        const name = text(body.name, assetNameMax).trim();
        if (!name) return json(res, 400, { error: '素材名称不能为空。' });
        const sendMode = asset.kind === 'upload' ? 'file' : body.sendMode === 'file' ? 'file' : 'link';
        database.prepare('UPDATE assets SET name = ?, description = ?, send_mode = ?, updated_at = ? WHERE id = ?')
          .run(name, text(body.description, assetDescriptionMax).trim(), sendMode, new Date().toISOString(), asset.id);
        return json(res, 200, { assets: assetList() });
      }
      if (req.method === 'DELETE' && !assetRoute.file) {
        database.prepare('DELETE FROM assets WHERE id = ?').run(asset.id);
        database.prepare('DELETE FROM asset_sends WHERE asset_id = ?').run(asset.id);
        recordProcessing('ASSET_DELETED', 'SUCCESS', { detail: asset.kind });
        return json(res, 200, { assets: assetList() });
      }
    }

    // ---- 自动跟进 ----

    if (req.method === 'GET' && url.pathname === '/api/exclusions') return json(res, 200, { exclusions: exclusionList() });
    if (req.method === 'GET' && url.pathname === '/api/exclusions/candidates') {
      try {
        return json(res, 200, { candidates: await exclusionCandidates() });
      } catch (candidateError) {
        return json(res, 409, { error: candidateError instanceof Error ? candidateError.message : '读取现有会话失败' });
      }
    }
    if (req.method === 'POST' && url.pathname === '/api/exclusions') {
      let result;
      try {
        result = await addExclusions(await readJson(req));
      } catch (addError) {
        return json(res, 400, { error: addError instanceof Error ? addError.message : '添加失败' });
      }
      recordProcessing('EXCLUSIONS', 'ADDED', { detail: `added ${result.added}` });
      return json(res, 200, { result, exclusions: exclusionList() });
    }
    const exclusionMatch = url.pathname.match(/^\/api\/exclusions\/([0-9a-f-]{36})$/i);
    if (req.method === 'DELETE' && exclusionMatch) {
      const removed = database.prepare('DELETE FROM reply_exclusions WHERE id = ?').run(exclusionMatch[1]);
      if (!removed.changes) return json(res, 404, { error: '这条记录已不存在' });
      recordProcessing('EXCLUSIONS', 'REMOVED', { detail: 'removed 1' });
      return json(res, 200, { exclusions: exclusionList() });
    }

    if (req.method === 'GET' && url.pathname === '/api/follow-up') return json(res, 200, followUpView());

    if (req.method === 'PUT' && url.pathname === '/api/follow-up') {
      const body = await readJson(req);
      let steps;
      let dailyCap;
      try {
        steps = normalizeFollowUpSteps(body.steps ?? [], new Set(assetList().map((asset) => asset.id)));
        dailyCap = normalizeFollowUpDailyCap(body.dailyCap ?? followUpDailyCapDefault);
      } catch (validationError) {
        return json(res, 400, { error: validationError.message });
      }
      const enabled = body.enabled === true;
      database.prepare('UPDATE follow_up_rules SET enabled = ?, steps = ?, daily_cap = ?, updated_at = ? WHERE id = 1')
        .run(Number(enabled), JSON.stringify(steps), dailyCap, new Date().toISOString());
      recordProcessing('SETTINGS_SAVED', 'SUCCESS', { detail: `Follow-up rules updated · ${enabled ? 'enabled' : 'disabled'} · ${steps.length} steps` });
      return json(res, 200, followUpView());
    }

    if (req.method === 'POST' && url.pathname === '/api/follow-up/run-now') {
      if (followUpRunning) return json(res, 200, { started: false, reason: 'ALREADY_RUNNING' });
      const gate = followUpGate(getFollowUpRules(), getSettings());
      if (!gate.ok) return json(res, 200, { started: false, reason: gate.reason, startLabel: gate.startLabel ?? null });
      const status = await sessionStatus().catch(() => null);
      if (!status?.current || status.current.status !== 'WORKING') return json(res, 200, { started: false, reason: 'SESSION_NOT_WORKING' });
      void runFollowUpSweep().catch(() => recordProcessing('FOLLOW_UP', 'INTERNAL_ERROR', { detail: 'SWEEP_FAILED' }));
      return json(res, 200, { started: true });
    }

    // ---- 会话 ----

    if (req.method === 'POST' && url.pathname === '/api/default/create') {
      const response = await waha('/api/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'default', start: false }),
      });
      if (!response.ok) return json(res, response.status, { error: await readError(response) });
      return json(res, 200, await sessionStatus());
    }

    if (req.method === 'POST' && url.pathname === '/api/default/start') {
      const response = await waha('/api/sessions/default/start', { method: 'POST' });
      if (!response.ok) return json(res, response.status, { error: await readError(response) });
      return json(res, 200, await sessionStatus());
    }

    if (req.method === 'GET' && url.pathname === '/api/default/qr') {
      const response = await waha('/api/default/auth/qr?format=image', { accept: 'image/png' });
      if (!response.ok) return json(res, response.status, { error: await readError(response) });
      res.writeHead(200, { ...securityHeaders, 'Content-Type': response.headers.get('content-type') || 'image/png' });
      return res.end(Buffer.from(await response.arrayBuffer()));
    }

    if (req.method === 'POST' && url.pathname === '/api/default/pairing-code') {
      const body = await readJson(req);
      const phoneNumber = pairingPhoneNumber(body.phoneNumber);
      if (!phoneNumber) return json(res, 400, { error: '请输入有效的国际电话号码（仅数字，8–15 位）。' });
      const status = await sessionStatus();
      if (!status.current) return json(res, 409, { error: '请先创建并启动 default 会话。' });
      if (status.current.status !== 'SCAN_QR_CODE') return json(res, 409, { error: '电话配对码仅在会话等待连接时可获取。当前会话无需重新配对。' });
      const response = await waha('/api/default/auth/request-code', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ phoneNumber }),
      });
      if (!response.ok) return json(res, response.status, { error: '暂时无法获取配对码，请改用二维码或稍后重试。' });
      const result = await response.json();
      if (typeof result?.code !== 'string' || !result.code) return json(res, 502, { error: 'WAHA 未返回可用配对码，请改用二维码。' });
      return json(res, 200, { code: result.code });
    }

    if (req.method === 'GET') return serveStatic(res, url.pathname);
    return json(res, 405, { error: 'Method not allowed' });
  } catch (error) {
    return json(res, 502, { error: error instanceof Error ? error.message : 'Unable to reach WAHA' });
  }
});

server.listen(port, '0.0.0.0', () => console.log(`WAHA local panel listening on ${port}`));

const followUpTick = () => {
  void runFollowUpSweep().catch((error) => recordProcessing('FOLLOW_UP', 'INTERNAL_ERROR', { detail: scrubIdentifiers(error?.message || error, 120) }));
};
const followUpInitialTimer = setTimeout(followUpTick, followUpSweepStartDelayMs);
followUpInitialTimer.unref?.();
const followUpIntervalTimer = setInterval(followUpTick, followUpSweepIntervalMs);
followUpIntervalTimer.unref?.();
