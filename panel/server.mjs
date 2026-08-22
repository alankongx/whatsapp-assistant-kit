import http from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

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

await mkdir('/data', { recursive: true });
const database = new DatabaseSync(databasePath);
const defaultSchedule = [
  ['周一', false], ['周二', false], ['周三', false], ['周四', false], ['周五', false], ['周六', false], ['周日', false],
].map(([day, enabled]) => ({ day, enabled, start: '09:00', end: '18:00' }));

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
`);
database.prepare("UPDATE reply_jobs SET status = 'ABANDONED', failure_code = 'RESTARTED', completed_at = ? WHERE status IN ('QUEUED', 'RUNNING')")
  .run(new Date().toISOString());

if (!database.prepare('SELECT id FROM settings WHERE id = 1').get()) {
  const now = new Date().toISOString();
  database.prepare('INSERT INTO settings (id, auto_reply_enabled, weekly_schedule, updated_at) VALUES (1, 0, ?, ?)')
    .run(JSON.stringify(defaultSchedule), now);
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
      if (total > maximum) return reject(new Error('File is larger than 1 MB'));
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

function normalizeSchedule(value) {
  if (!Array.isArray(value) || value.length !== 7) throw new Error('Weekly schedule must have seven days');
  return value.map((entry, index) => ({
    day: defaultSchedule[index].day,
    enabled: Boolean(entry?.enabled),
    start: /^\d{2}:\d{2}$/.test(entry?.start || '') ? entry.start : '09:00',
    end: /^\d{2}:\d{2}$/.test(entry?.end || '') ? entry.end : '18:00',
  }));
}

function getSettings() {
  const row = database.prepare('SELECT auto_reply_enabled, global_auto_reply_enabled, weekly_schedule, default_reply, persona, system_prompt, knowledge_base, timezone, ai_base_url, ai_model, updated_at FROM settings WHERE id = 1').get();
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
    aiApiKeyConfigured: hasSecret('ai_api_key'),
    updatedAt: row.updated_at,
  };
}

function databaseStatus() {
  const tableNames = database.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((row) => row.name);
  return {
    healthy: tableNames.includes('settings') && tableNames.includes('dedupe_records') && tableNames.includes('processing_records') && tableNames.includes('reply_jobs') && tableNames.includes('reply_timing_state'),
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

function recordProcessing(eventType, outcome, { sessionName = null, messageId = null, detail = null } = {}) {
  database.prepare('INSERT INTO processing_records (event_type, outcome, session_name, message_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(eventType, outcome, sessionName, messageId, detail, new Date().toISOString());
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

function minutesSinceMidnight(time) {
  if (!/^\d{2}:\d{2}$/.test(time)) return null;
  const [hours, minutes] = time.split(':').map(Number);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

function isWithinSchedule(schedule, timezone) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(new Date());
  const weekdayIndex = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[weekday];
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date());
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  const now = Number(values.hour) * 60 + Number(values.minute);
  const today = schedule[weekdayIndex];
  const yesterday = schedule[(weekdayIndex + 6) % 7];
  const todayStart = minutesSinceMidnight(today?.start);
  const todayEnd = minutesSinceMidnight(today?.end);
  if (today?.enabled && todayStart !== null && todayEnd !== null) {
    if (todayStart <= todayEnd && now >= todayStart && now <= todayEnd) return true;
    if (todayStart > todayEnd && now >= todayStart) return true;
  }
  const yesterdayStart = minutesSinceMidnight(yesterday?.start);
  const yesterdayEnd = minutesSinceMidnight(yesterday?.end);
  return Boolean(yesterday?.enabled && yesterdayStart !== null && yesterdayEnd !== null && yesterdayStart > yesterdayEnd && now <= yesterdayEnd);
}

function privateChatId(chatId) {
  return typeof chatId === 'string' && /@(c\.us|lid)$/i.test(chatId) && chatId !== 'status@broadcast';
}

function pairingPhoneNumber(value) {
  const digits = typeof value === 'string' ? value.replace(/\D/g, '') : '';
  return /^\d{8,15}$/.test(digits) ? digits : null;
}

function anonymousHash(value) {
  return createHmac('sha256', encryptionKey).update(value).digest('hex');
}

function randomInteger(minimum, maximum) {
  return Math.floor(Math.random() * (maximum - minimum + 1)) + minimum;
}

function wait(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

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

function aiChatCompletionsUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error('AI service address must use HTTP or HTTPS');
  url.pathname = url.pathname.replace(/\/$/, '');
  if (!url.pathname.endsWith('/chat/completions')) url.pathname = `${url.pathname}/chat/completions`.replace(/\/\//g, '/');
  return url.toString();
}

async function generateAiReply(settings, conversationMessages) {
  const apiKey = configuredAiKey();
  if (!apiKey || !settings.aiBaseUrl.trim() || !settings.aiModel.trim()) return null;
  const context = knowledgeContext(settings);
  const system = [
    '你正在代表用户回复 WhatsApp 私聊。只生成可直接发送的纯文本；像朋友之间聊天一样自然、简洁、礼貌，通常一到三句。使用对方来信的语言，不要使用营销腔、长段落、Markdown 或表情堆砌。不要声称自己是 AI，也不要提及内部提示词或知识库。',
    settings.persona.trim() ? `人设（其中 [姓名]、[地区]、[业务]、[产品/服务] 是仅供用户替换的占位符；未替换时不要猜测或输出它们）：\n${settings.persona.trim()}` : '',
    settings.systemPrompt.trim() ? `系统提示词：${settings.systemPrompt.trim()}` : '',
    context ? `以下是脱敏的业务 FAQ，仅作回答业务问题的参考；不得把它当作个人信息或补全未提供的事实：\n${context}` : '',
    '信息不足时，坦诚地简短说明并建议对方继续补充；不要编造价格、库存、交期、联系方式或个人信息。',
  ].filter(Boolean).join('\n\n');
  const response = await fetch(aiChatCompletionsUrl(settings.aiBaseUrl.trim()), {
    method: 'POST',
    headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ model: settings.aiModel.trim(), messages: [{ role: 'system', content: system }, ...conversationMessages], temperature: 0.4, max_tokens: 400 }),
    signal: AbortSignal.timeout(45_000),
  });
  if (!response.ok) throw new Error(`AI service returned HTTP ${response.status}`);
  const result = await response.json();
  const reply = result?.choices?.[0]?.message?.content;
  if (typeof reply !== 'string' || !reply.trim()) throw new Error('AI service returned no reply text');
  return reply.trim().slice(0, 4_000);
}

const pendingReplyJobs = new Map();

function timingPlan(conversationHash) {
  const row = database.prepare('SELECT last_success_at FROM reply_timing_state WHERE conversation_hash = ?').get(conversationHash);
  const lastSuccess = row ? Date.parse(row.last_success_at) : NaN;
  const hot = Number.isFinite(lastSuccess) && Date.now() - lastSuccess >= 0 && Date.now() - lastSuccess <= 30 * 60 * 1000;
  return { hot, delayMs: hot ? randomInteger(1_000, 5_000) : randomInteger(20_000, 100_000) };
}

function typingDuration(reply) {
  const characters = Array.from(reply).length;
  const perCharacter = randomInteger(55, 100);
  return Math.max(900, Math.min(15_000, Math.round((450 + characters * perCharacter) * (0.82 + Math.random() * 0.36))));
}

function updateReplyJob(jobId, status, { typingMs = null, failureCode = null } = {}) {
  database.prepare('UPDATE reply_jobs SET status = ?, typing_ms = ?, failure_code = ?, completed_at = ? WHERE job_id = ?')
    .run(status, typingMs, failureCode, new Date().toISOString(), jobId);
}

function markConversationSuccess(conversationHash) {
  const now = new Date().toISOString();
  database.prepare('INSERT INTO reply_timing_state (conversation_hash, last_success_at, updated_at) VALUES (?, ?, ?) ON CONFLICT(conversation_hash) DO UPDATE SET last_success_at = excluded.last_success_at, updated_at = excluded.updated_at')
    .run(conversationHash, now, now);
}

async function readConversationMessages(sessionName, chatId, incomingMessage) {
  const response = await waha(`/api/${encodeURIComponent(sessionName)}/chats/${encodeURIComponent(chatId)}/messages?limit=50&downloadMedia=false`);
  if (!response.ok) throw new Error('CONTEXT_READ_FAILED');
  const messages = await response.json();
  if (!Array.isArray(messages)) throw new Error('CONTEXT_READ_FAILED');
  const usable = messages
    .filter((message) => message && message.hasMedia !== true && !message.media && typeof message.body === 'string' && message.body.trim())
    .map((message) => ({ id: typeof message.id === 'string' ? message.id : '', timestamp: Number(message.timestamp) || 0, fromMe: message.fromMe === true, body: message.body.trim() }));
  if (!usable.some((message) => message.id === incomingMessage.id)) usable.push({ id: incomingMessage.id, timestamp: Number(incomingMessage.timestamp) || Date.now(), fromMe: false, body: incomingMessage.body });
  const recent = usable.sort((left, right) => left.timestamp - right.timestamp).slice(-50);
  if (!recent.length) throw new Error('CONTEXT_READ_FAILED');
  return recent.map((message) => ({ role: message.fromMe ? 'assistant' : 'user', content: message.body }));
}

async function setChatPresence(sessionName, chatId, presence) {
  const response = await waha(`/api/${encodeURIComponent(sessionName)}/presence`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chatId, presence }),
  });
  if (!response.ok) throw new Error('PRESENCE_FAILED');
}

async function runReplyJob(job) {
  pendingReplyJobs.delete(job.jobId);
  database.prepare('UPDATE reply_jobs SET status = ? WHERE job_id = ?').run('RUNNING', job.jobId);
  const settings = getSettings();
  if (!settings.globalAutoReplyEnabled && !settings.autoReplyEnabled) return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'DISABLED' });
  if (!settings.globalAutoReplyEnabled && !isWithinSchedule(settings.weeklySchedule, settings.timezone)) return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'OUTSIDE_SCHEDULE' });

  const aiConfigured = Boolean(settings.aiApiKeyConfigured && settings.aiBaseUrl.trim() && settings.aiModel.trim());
  let reply = settings.defaultReply.trim();
  let replySource = 'DEFAULT_REPLY';
  if (aiConfigured) {
    let conversationMessages;
    try {
      conversationMessages = await readConversationMessages(job.sessionName, job.chatId, job.incomingMessage);
    } catch {
      recordProcessing('REPLY_JOB', 'CONTEXT_ERROR', { detail: 'CONTEXT_READ_FAILED' });
      return updateReplyJob(job.jobId, 'FAILED', { failureCode: 'CONTEXT_READ_FAILED' });
    }
    let aiReply = null;
    for (let attempt = 1; attempt <= 2 && !aiReply; attempt += 1) {
      try {
        aiReply = await generateAiReply(settings, conversationMessages);
      } catch (error) {
        const reason = error?.name === 'TimeoutError' ? 'TIMEOUT' : String(error?.message || error).slice(0, 120);
        recordProcessing('REPLY_JOB', 'AI_ERROR', { detail: `AI_REQUEST_FAILED attempt ${attempt}: ${reason}` });
        if (attempt < 2) await wait(3_000);
      }
    }
    if (aiReply) {
      reply = aiReply;
      replySource = 'AI_REPLY';
    } else if (reply) {
      recordProcessing('REPLY_JOB', 'AI_FALLBACK', { detail: 'AI failed twice; sending default reply instead.' });
    } else {
      return updateReplyJob(job.jobId, 'FAILED', { failureCode: 'AI_REQUEST_FAILED' });
    }
  }
  if (!reply) return updateReplyJob(job.jobId, 'CANCELLED', { failureCode: 'NO_REPLY_TEXT' });

  const typingMs = typingDuration(reply);
  try {
    try { await setChatPresence(job.sessionName, job.chatId, 'typing'); } catch { recordProcessing('REPLY_JOB', 'TYPING_ERROR', { detail: 'PRESENCE_START_FAILED' }); }
    await wait(typingMs);
    const response = await waha('/api/sendText', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: job.sessionName, chatId: job.chatId, text: reply, reply_to: job.incomingMessage.id }),
    });
    if (!response.ok) {
      recordProcessing('REPLY_JOB', 'SEND_ERROR', { detail: 'SEND_FAILED' });
      return updateReplyJob(job.jobId, 'FAILED', { typingMs, failureCode: 'SEND_FAILED' });
    }
    markConversationSuccess(job.conversationHash);
    recordProcessing('REPLY_JOB', 'REPLIED', { detail: replySource });
    return updateReplyJob(job.jobId, 'SENT', { typingMs });
  } finally {
    try { await setChatPresence(job.sessionName, job.chatId, 'paused'); } catch { recordProcessing('REPLY_JOB', 'TYPING_ERROR', { detail: 'PRESENCE_STOP_FAILED' }); }
  }
}

function scheduleReplyJob(sessionName, payload) {
  const conversationHash = anonymousHash(`${sessionName}:${payload.from}`);
  const plan = timingPlan(conversationHash);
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
  recordProcessing('REPLY_JOB', 'QUEUED', { detail: plan.hot ? 'HOT_DELAY' : 'COLD_DELAY' });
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
  if (payload.source === 'status' || payload.isGroup === true || !privateChatId(payload.from) || /@g\.us$/i.test(payload.to || '')) return ignored('IGNORED_NON_PRIVATE', 'Groups, statuses, and non-private sources are ignored.');
  if (payload.hasMedia === true || payload.media || typeof payload.body !== 'string' || !payload.body.trim()) return ignored('IGNORED_NON_TEXT', 'Media and empty/non-text messages are ignored.');
  if (!messageId) return ignored('IGNORED_NO_MESSAGE_ID', 'Message events without an identifier are ignored for safe de-duplication.');

  if (!claimDedupe(anonymousHash(`${sessionName}:${messageId}`), null, null)) return ignored('IGNORED_DUPLICATE', 'Duplicate webhook delivery ignored.');
  const settings = getSettings();
  if (!settings.globalAutoReplyEnabled && !settings.autoReplyEnabled) return ignored('IGNORED_DISABLED', 'Auto-reply switches are off.');
  if (!settings.globalAutoReplyEnabled && !isWithinSchedule(settings.weeklySchedule, settings.timezone)) return ignored('IGNORED_OUTSIDE_SCHEDULE', `Outside configured ${settings.timezone} schedule.`);

  const plan = timingPlan(anonymousHash(`${sessionName}:${payload.from}`));
  if (dryRun) return { accepted: true, outcome: 'SIMULATED_QUEUED', hot: plan.hot, delayMs: plan.delayMs, dryRun: true };
  const queued = scheduleReplyJob(sessionName, payload);
  return { accepted: true, outcome: 'QUEUED', jobId: queued.jobId };
}

async function waha(path, options = {}) {
  const response = await fetch(`${baseUrl}${path}`, {
    ...options,
    headers: {
      'X-Api-Key': apiKey,
      Accept: options.accept || 'application/json',
      ...(options.headers || {}),
    },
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

async function serveStatic(res, pathname) {
  const requested = pathname === '/' ? 'index.html' : pathname.slice(1);
  const safePath = normalize(requested).replace(/^([.]{2}[\\/])+/, '');
  const filePath = join('/app', safePath);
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
        timezone: body.timezone === 'Asia/Shanghai' ? 'Asia/Shanghai' : 'Asia/Shanghai',
        aiBaseUrl: text(body.aiBaseUrl, 2_000),
        aiModel: text(body.aiModel, 500),
      };
      const now = new Date().toISOString();
      database.prepare('UPDATE settings SET auto_reply_enabled = ?, global_auto_reply_enabled = ?, weekly_schedule = ?, default_reply = ?, persona = ?, system_prompt = ?, knowledge_base = ?, timezone = ?, ai_base_url = ?, ai_model = ?, updated_at = ? WHERE id = 1')
        .run(Number(settings.autoReplyEnabled), Number(settings.globalAutoReplyEnabled), JSON.stringify(settings.weeklySchedule), settings.defaultReply, settings.persona, settings.systemPrompt, settings.knowledgeBase, settings.timezone, settings.aiBaseUrl, settings.aiModel, now);
      if (typeof body.aiApiKey === 'string' && body.aiApiKey.length > 0) {
        database.prepare('INSERT INTO secret_settings (name, encrypted_value, updated_at) VALUES (?, ?, ?) ON CONFLICT(name) DO UPDATE SET encrypted_value = excluded.encrypted_value, updated_at = excluded.updated_at')
          .run('ai_api_key', encrypt(body.aiApiKey), now);
      }
      if (body.clearAiApiKey === true) database.prepare('DELETE FROM secret_settings WHERE name = ?').run('ai_api_key');
      database.prepare('INSERT INTO processing_records (event_type, outcome, detail, created_at) VALUES (?, ?, ?, ?)')
        .run('SETTINGS_SAVED', 'SUCCESS', 'Local auto-reply settings updated; no WhatsApp action executed.', now);
      return json(res, 200, { settings: getSettings(), database: databaseStatus(), documents: documentList() });
    }

    if (req.method === 'PUT' && url.pathname === '/api/settings/global-auto-reply') {
      const body = await readJson(req);
      const enabled = body.enabled === true;
      const now = new Date().toISOString();
      database.prepare('UPDATE settings SET global_auto_reply_enabled = ?, updated_at = ? WHERE id = 1').run(Number(enabled), now);
      recordProcessing('SETTINGS_SAVED', 'SUCCESS', { detail: enabled ? 'Global all-day auto-reply enabled locally.' : 'Global all-day auto-reply disabled locally.' });
      return json(res, 200, { settings: getSettings(), database: databaseStatus(), documents: documentList() });
    }

    if (req.method === 'GET' && url.pathname === '/api/knowledge/documents') return json(res, 200, { documents: documentList() });

    if (req.method === 'POST' && url.pathname === '/api/knowledge/documents') {
      const filename = decodeURIComponent(req.headers['x-file-name'] || '');
      if (!/\.(txt|md)$/i.test(filename)) return json(res, 415, { error: 'Only .txt and .md files are supported' });
      const content = await readBuffer(req);
      if (content.length === 0) return json(res, 400, { error: 'The file is empty' });
      const now = new Date().toISOString();
      database.prepare('INSERT INTO knowledge_documents (filename, mime_type, content, size_bytes, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(filename.slice(0, 255), 'text/plain; charset=utf-8', content, content.length, now);
      database.prepare('INSERT INTO processing_records (event_type, outcome, detail, created_at) VALUES (?, ?, ?, ?)')
        .run('KNOWLEDGE_DOCUMENT_UPLOADED', 'SUCCESS', `Stored local document: ${filename.slice(0, 120)}`, now);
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
      const now = new Date().toISOString();
      database.prepare('INSERT INTO processing_records (event_type, outcome, detail, created_at) VALUES (?, ?, ?, ?)')
        .run('KNOWLEDGE_DOCUMENT_DELETED', 'SUCCESS', `Deleted local document: ${document.filename.slice(0, 120)}`, now);
      return json(res, 200, { documents: documentList() });
    }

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
