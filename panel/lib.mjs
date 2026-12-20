// 面板的纯逻辑：排班判定、拟人节奏、素材协议、自动跟进判定。
// 不碰数据库、不发请求，tests/panel-lib.test.mjs 用 node --test 直接覆盖。

// ---- 基础 ----

export function randomInteger(minimum, maximum, random = Math.random) {
  return Math.floor(random() * (maximum - minimum + 1)) + minimum;
}

/** WAHA 的时间戳是秒；偶尔会给毫秒，按量级归一成秒。 */
export function toSeconds(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return number > 1e12 ? Math.floor(number / 1000) : Math.floor(number);
}

/** 私聊：@c.us（直接是号码）或 @lid（WhatsApp 新的隐藏 ID）。群、状态、频道、广播都不算。 */
export function isPrivateChatId(chatId) {
  return typeof chatId === 'string' && /@(c\.us|lid)$/i.test(chatId) && chatId !== 'status@broadcast';
}

/**
 * 从 WAHA 发送接口的返回里抠出消息 ID。不同引擎返回形态不一：
 * NOWEB 常是字符串，WEBJS 是对象（_serialized / id）。抠不出来返回 undefined，
 * 调用方靠正文哈希兜底标记，不抛错。
 */
export function extractWahaMessageId(result) {
  const id = result?.id;
  if (typeof id === 'string' && id) return id;
  if (id && typeof id === 'object') {
    if (typeof id._serialized === 'string' && id._serialized) return id._serialized;
    if (typeof id.id === 'string' && id.id) return id.id;
  }
  return undefined;
}

/** 存进数据库的错误信息先脱敏：连续 6 位以上数字（可能是号码）一律抹掉，再截断。 */
export function scrubIdentifiers(value, maximum = 200) {
  return String(value ?? '').replace(/\d{6,}/g, '…').slice(0, maximum);
}

// ---- 排班 ----

export const weekdayNames = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];

export function defaultWeeklySchedule() {
  return weekdayNames.map((day) => ({ day, enabled: false, start: '09:00', end: '18:00' }));
}

export function normalizeSchedule(value) {
  if (!Array.isArray(value) || value.length !== 7) throw new Error('Weekly schedule must have seven days');
  return value.map((entry, index) => ({
    day: weekdayNames[index],
    enabled: Boolean(entry?.enabled),
    start: minutesSinceMidnight(entry?.start) !== null ? entry.start : '09:00',
    end: minutesSinceMidnight(entry?.end) !== null ? entry.end : '18:00',
  }));
}

export function minutesSinceMidnight(time) {
  if (!/^\d{2}:\d{2}$/.test(time || '')) return null;
  const [hours, minutes] = time.split(':').map(Number);
  return hours < 24 && minutes < 60 ? hours * 60 + minutes : null;
}

/** 今天在时段内，或昨天的跨午夜时段延伸到现在，都算在排班内。 */
export function isWithinSchedule(schedule, timezone, now = new Date()) {
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(now);
  const weekdayIndex = { Mon: 0, Tue: 1, Wed: 2, Thu: 3, Fri: 4, Sat: 5, Sun: 6 }[weekday];
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now);
  const values = Object.fromEntries(parts.filter((part) => part.type !== 'literal').map((part) => [part.type, part.value]));
  const current = Number(values.hour) * 60 + Number(values.minute);
  const today = schedule[weekdayIndex];
  const yesterday = schedule[(weekdayIndex + 6) % 7];
  const todayStart = minutesSinceMidnight(today?.start);
  const todayEnd = minutesSinceMidnight(today?.end);
  if (today?.enabled && todayStart !== null && todayEnd !== null) {
    if (todayStart <= todayEnd && current >= todayStart && current <= todayEnd) return true;
    if (todayStart > todayEnd && current >= todayStart) return true;
  }
  const yesterdayStart = minutesSinceMidnight(yesterday?.start);
  const yesterdayEnd = minutesSinceMidnight(yesterday?.end);
  return Boolean(yesterday?.enabled && yesterdayStart !== null && yesterdayEnd !== null && yesterdayStart > yesterdayEnd && current <= yesterdayEnd);
}

// ---- 拟人节奏 ----

export const hotConversationWindowMs = 30 * 60 * 1000;

/** 热对话（30 分钟内刚成功回复过）等 1–5 秒；冷对话等 20–100 秒，像是刚看到手机。 */
export function replyDelayPlan(lastSuccessAtMs, now = Date.now(), random = Math.random) {
  const elapsed = Number.isFinite(lastSuccessAtMs) ? now - lastSuccessAtMs : Number.POSITIVE_INFINITY;
  const hot = elapsed >= 0 && elapsed <= hotConversationWindowMs;
  return { hot, delayMs: hot ? randomInteger(1_000, 5_000, random) : randomInteger(20_000, 100_000, random) };
}

/** 「正在输入」时长按回复字数算，带随机波动，封顶 15 秒。 */
export function typingDurationMs(reply, random = Math.random) {
  const characters = Array.from(reply).length;
  const perCharacter = randomInteger(55, 100, random);
  const jitter = 0.82 + random() * 0.36;
  return Math.max(900, Math.min(15_000, Math.round((450 + characters * perCharacter) * jitter)));
}

// ---- AI 服务 ----

export function aiChatCompletionsUrl(baseUrl) {
  const url = new URL(baseUrl);
  if (!/^https?:$/.test(url.protocol)) throw new Error('AI service address must use HTTP or HTTPS');
  url.pathname = url.pathname.replace(/\/+$/, '');
  if (!url.pathname.endsWith('/chat/completions')) url.pathname = `${url.pathname}/chat/completions`.replace(/\/{2,}/g, '/');
  url.search = '';
  url.hash = '';
  return url.toString();
}

/**
 * 配置错误重试多少次都不会好：Key 无效、欠费、没权限、模型不存在。
 * 这类错误不重试；限流、超时、网络抖动不算。
 */
const permanentAiErrorPattern = /api[_ ]?key not valid|invalid api key|api_key_invalid|incorrect api key|invalid_api_key|unauthenticated|unauthorized|permission denied|forbidden|billing|insufficient_quota|insufficient balance|quota exceeded|exceeded your current quota|invalid argument|is not found|model_not_found|does not exist|not supported|HTTP 401|HTTP 402|HTTP 403|HTTP 404/i;

export function isPermanentAiError(message) {
  return permanentAiErrorPattern.test(message);
}

// ---- 素材库 ----
// 素材 = 上传的文件（存本机 SQLite，发送时走 base64 附件）或外部 URL（自己网站媒体库）。

export const assetMaxBytes = 15_000_000;
export const assetNameMax = 120;
export const assetDescriptionMax = 500;
/** 同一会话内同一素材的防重发窗口：7 天内发过就不再自动发。 */
export const assetDedupeDays = 7;

/** 允许上传的扩展名与 MIME；目录/资料的主场景是 PDF 与图片，视频给产品演示用。 */
export const assetExtensionMimes = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  mp4: 'video/mp4',
};

export function assetMimeForFilename(filename) {
  const extension = String(filename || '').toLowerCase().match(/\.([a-z0-9]+)$/)?.[1] ?? '';
  return assetExtensionMimes[extension];
}

// AI 发送标记协议：不依赖 function calling —— 把可用素材列进系统提示词，
// 模型判断客户在索要资料时，在回复末尾输出 <<send:编号>>；
// 发送前剥掉标记，正文照发，素材跟着发出去。

const assetMarkerPattern = /<<\s*send\s*:\s*(\d{1,2})\s*>>/gi;

/**
 * 从 AI 回复里剥离素材标记。返回清理后的文本与第一个有效编号（1 起）；
 * 一次最多发一个素材，多余标记全部剥掉忽略。
 */
export function extractAssetMarkers(text, assetCount) {
  let index;
  const cleaned = text.replace(assetMarkerPattern, (_match, captured) => {
    const value = Number(captured);
    if (index === undefined && value >= 1 && value <= assetCount) index = value;
    return '';
  }).replace(/[ \t]+$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
  return { text: cleaned, index };
}

/** 系统提示词里的素材段落；没有素材时返回空串（提示词里就不提这套协议）。 */
export function assetPromptSection(assets) {
  if (!assets.length) return '';
  const lines = assets.map((asset, position) => `${position + 1}. ${asset.name}${asset.description.trim() ? ` —— ${asset.description.trim()}` : ''}`);
  return [
    '可发送的素材（客户明确索要目录、资料、报价单等且下列素材匹配时才使用）：',
    ...lines,
    '需要发送素材时，先正常写完给客户的回复，然后另起一行输出 <<send:编号>>（例如 <<send:1>>）。规则：标记不是给客户看的，正文里不要提到它；一次最多一个素材；拿不准就不要输出标记。',
  ].join('\n');
}

// ---- 自动跟进 ----

export const followUpMaxSteps = 5;
/** 步骤间隔下限 4 小时：更短的「跟进」在 WhatsApp 上就是骚扰，也是封号风险。 */
export const followUpMinAfterHours = 4;
export const followUpMaxAfterHours = 24 * 90;
/** 每天的发送上限（v1.4 起按面板时区的自然日数；回滚开关 WA_FOLLOWUP_PACING=off 时按滚动 24 小时）。主动触达是非官方通道最招风控的行为，默认给得很保守。 */
export const followUpDailyCapDefault = 10;
export const followUpDailyCapMax = 100;
/** 单轮扫描最多发几条（回滚开关关掉新节奏时用的旧值；新节奏见 followUpPacing.maxPerSweep）。 */
export const followUpMaxPerSweep = 5;
/** 到点后的有效发送窗口：过点 7 天还没发出去（比如刚开启跟进的老会话）就不再补发。 */
export const followUpFireWindowHours = 24 * 7;
export const followUpTemplateMax = 2_000;
/** 只在这个时段主动发消息（面板时区），深夜齐发是典型的机器人特征。 */
export const followUpSendHourStart = 9;
export const followUpSendHourEnd = 22;

/**
 * 校验并规整跟进步骤。assetIds 是现存素材 id 集合；引用不存在的素材直接报错，
 * 而不是留一个发不出去的步骤。错误信息直接面向用户展示。
 */
export function normalizeFollowUpSteps(value, assetIds = new Set()) {
  if (!Array.isArray(value)) throw new Error('跟进步骤格式不正确。');
  if (value.length > followUpMaxSteps) throw new Error(`最多 ${followUpMaxSteps} 个步骤。`);
  return value.map((raw, position) => {
    const afterHours = Number(raw?.afterHours);
    if (!Number.isInteger(afterHours) || afterHours < followUpMinAfterHours || afterHours > followUpMaxAfterHours) {
      throw new Error(`第 ${position + 1} 步：间隔要在 ${followUpMinAfterHours} 小时到 ${followUpMaxAfterHours / 24} 天之间。`);
    }
    const mode = raw?.mode === 'ai' ? 'ai' : raw?.mode === 'template' ? 'template' : null;
    if (!mode) throw new Error(`第 ${position + 1} 步：方式只能是固定话术或 AI 生成。`);
    const template = typeof raw?.template === 'string' ? raw.template.slice(0, followUpTemplateMax) : '';
    if (mode === 'template' && !template.trim()) throw new Error(`第 ${position + 1} 步：固定话术模式必须填写话术。`);
    const assetId = typeof raw?.assetId === 'string' && raw.assetId ? raw.assetId : null;
    if (assetId && !assetIds.has(assetId)) throw new Error(`第 ${position + 1} 步：附带的素材不存在，可能已被删除。`);
    const id = typeof raw?.id === 'string' && raw.id.trim() ? raw.id.trim().slice(0, 40) : `step-${position + 1}`;
    return { id, afterHours, mode, template, assetId };
  });
}

export function normalizeFollowUpDailyCap(value) {
  const cap = Number(value);
  if (!Number.isInteger(cap) || cap < 1 || cap > followUpDailyCapMax) {
    throw new Error(`每天上限要在 1 到 ${followUpDailyCapMax} 之间。`);
  }
  return cap;
}

/**
 * 单个会话的跟进判定。核心规则：
 * - 客户是最后发言方 → 绝不跟进（那是「漏回」，跟进消息会答非所问），且清零已走的步骤，下次静默从第 1 步重来；
 * - 我方是最后发言方且静默时长到达当前步骤的间隔 → 发；
 * - 过点超过 followUpFireWindowHours 还没发 → 视为过期不补发。这样刚开启跟进时，
 *   几个月前的老会话不会被齐发一轮「跟进」（冷启动保护）。
 */
export function followUpDecision(input) {
  if (input.stopped) return { action: 'skip', reason: 'stopped' };
  if (!input.lastMessageFromMe) return input.stage > 0 ? { action: 'reset' } : { action: 'skip', reason: 'waiting_reply' };
  if (!input.steps.length) return { action: 'skip', reason: 'no_steps' };
  if (input.stage >= input.steps.length) return { action: 'skip', reason: 'done' };
  if (!input.lastMessageAt) return { action: 'skip', reason: 'not_due' };
  const step = input.steps[input.stage];
  const silenceHours = ((input.now ?? new Date()).getTime() - input.lastMessageAt * 1000) / 3_600_000;
  if (silenceHours < step.afterHours) return { action: 'skip', reason: 'not_due' };
  if (silenceHours > step.afterHours + followUpFireWindowHours) return { action: 'skip', reason: 'expired' };
  return { action: 'send', stepIndex: input.stage, step };
}

/** 是否在允许主动发消息的时段内（面板时区 09:00–22:00）。时区名无效时按不允许处理。 */
export function isWithinFollowUpWindow(timeZone, now = new Date()) {
  let hour;
  try {
    hour = Number(new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', hour12: false, hourCycle: 'h23' }).format(now));
  } catch {
    return false;
  }
  return Number.isFinite(hour) && hour >= followUpSendHourStart && hour < followUpSendHourEnd;
}

/** 同一轮扫描内两条跟进之间的间隔：90–240 秒随机，避免机器一样的整齐节奏。 */
export function followUpSpacingMs(random = Math.random) {
  return 90_000 + Math.floor(random() * 150_000);
}

// ---- 发送节奏打散（v1.4.0，同步 lead-dashboard docs/WA_FOLLOWUP_PACING_PLAN.md 第 1 期）----
// 原来每天 09:00 整一到点就连发、每轮 5 条，几天下来发送时刻都一样；现在每天开始时间随机、每小时有上限、每轮最多 2 条、
// 第一条前随机等一会儿、发之前再看一眼会话。回滚：.env 里 WA_FOLLOWUP_PACING=off。

export const followUpPacing = {
  /** 每天开始时间 = 09:00 + 0～90 分钟（按本机暗号 + 当地日期算，当天固定） */
  startJitterMinutes: 90,
  /** 每小时上限 = 每天上限 ÷ 6（向上取整），最少 2 条 */
  hourlyDivisor: 6,
  hourlyMin: 2,
  /** 单轮扫描最多发几条 */
  maxPerSweep: 2,
  /** 每轮第一条发出前先随机等 0～5 分钟，不踩在 15 分钟的整刻度上 */
  firstDelayMaxMs: 5 * 60_000,
};

/** 回滚开关 WA_FOLLOWUP_PACING=off：回到 09:00 整、滚动 24 小时、不限每小时、每轮 5 条、不先等。不填或别的值 = 新节奏 */
export function followUpPacingOn(raw) {
  return String(raw ?? '').trim().toLowerCase() !== 'off';
}

/** 面板时区的当地时钟 { date: YYYY-MM-DD, minute: 当天第几分钟, dayStartMs: 当地今天 0 点的时刻 }；时区无效返回 null */
export function followUpLocalClock(timeZone, now = new Date()) {
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-US', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
    }).formatToParts(now);
  } catch {
    return null;
  }
  const part = (type) => parts.find((item) => item.type === type)?.value ?? '';
  const [hour, minute, second] = [Number(part('hour')), Number(part('minute')), Number(part('second'))];
  if (![hour, minute, second].every(Number.isFinite)) return null;
  const date = `${part('year')}-${part('month')}-${part('day')}`;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const elapsedMs = ((hour * 60 + minute) * 60 + second) * 1000 + now.getUTCMilliseconds();
  return { date, minute: hour * 60 + minute, dayStartMs: now.getTime() - elapsedMs };
}

/** FNV-1a 32 位：稳定散列（不用于安全） */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 这一天从第几分钟开始发：09:00 + 0～90 分钟。seed 每台机器不同（server 传本机暗号算出来的值），同一天怎么算都一样，换一天就变 */
export function followUpDayStartMinute(seed, localDate) {
  return followUpSendHourStart * 60 + (fnv1a(`${seed}|${localDate}`) % (followUpPacing.startJitterMinutes + 1));
}

/** 「当天第几分钟」→ "9:47" */
export function followUpMinuteLabel(minute) {
  return `${Math.floor(minute / 60)}:${String(minute % 60).padStart(2, '0')}`;
}

/** 现在处在今天的哪个时段：before / open / after / bad_tz。pacing 关着时开始时间固定 09:00（旧行为） */
export function followUpWindowState({ timeZone, seed, pacing, now }) {
  const clock = followUpLocalClock(timeZone, now);
  if (!clock) return { phase: 'bad_tz', clock: null, startMinute: followUpSendHourStart * 60 };
  const startMinute = pacing ? followUpDayStartMinute(seed, clock.date) : followUpSendHourStart * 60;
  const phase = clock.minute < startMinute ? 'before' : clock.minute >= followUpSendHourEnd * 60 ? 'after' : 'open';
  return { phase, clock, startMinute };
}

/** 每小时上限 = max(2, ⌈每天上限 ÷ 6⌉) */
export function followUpHourlyCap(dailyCap) {
  return Math.max(followUpPacing.hourlyMin, Math.ceil(Math.max(0, dailyCap) / followUpPacing.hourlyDivisor));
}

/** 最近 24 小时发出的时间（毫秒）→ 今天（当地 0 点以来）几条、最近 60 分钟几条、滚动 24 小时几条 */
export function followUpSendCounts(sentAtMs, { nowMs, dayStartMs }) {
  const hourAgo = nowMs - 3_600_000;
  const dayAgo = nowMs - 24 * 3_600_000;
  let today = 0;
  let lastHour = 0;
  let last24h = 0;
  for (const at of sentAtMs) {
    if (at > nowMs) continue;
    if (at >= dayAgo) last24h += 1;
    if (dayStartMs !== null && dayStartMs !== undefined && at >= dayStartMs) today += 1;
    if (at >= hourAgo) lastHour += 1;
  }
  return { today, lastHour, last24h };
}

/** 这一轮最多还能发几条。pacing 开：min(每天剩余（按今天数）, 每小时剩余, 2)；关：min(滚动 24 小时剩余, 5) */
export function followUpSweepBudget({ dailyCap, pacing, counts }) {
  const budget = pacing
    ? Math.min(dailyCap - counts.today, followUpHourlyCap(dailyCap) - counts.lastHour, followUpPacing.maxPerSweep)
    : Math.min(dailyCap - counts.last24h, followUpMaxPerSweep);
  return Math.max(0, budget);
}

/**
 * 发之前再看一眼：取「判定时那条最后消息之后」的消息，有任何一条（客户回了、或你自己发了）就不发。
 * 判定那条本身（同一个消息 id）不算新消息；毫秒时间戳换成秒；拿不到时间的消息按「有新消息」算，宁可少发
 */
export function followUpStillQuiet(messages, lastMessageAt, lastMessageId = null) {
  return messages.every((message) => {
    if (lastMessageId && message?.id === lastMessageId) return true;
    const raw = Number(message?.timestamp);
    if (!Number.isFinite(raw) || raw <= 0) return false;
    const seconds = raw > 1e12 ? Math.floor(raw / 1000) : Math.floor(raw);
    return seconds <= lastMessageAt;
  });
}

/** 每轮第一条发出前随机等 0～5 分钟 */
export function followUpFirstDelayMs(random = Math.random) {
  return Math.floor(random() * followUpPacing.firstDelayMaxMs);
}

/** 状态行：「今天已发 3 / 10 条 · 今天 9:47 开始发，每小时最多 2 条」。pacing = { sentToday, startLabel, hourlyCap, phase, timeZone } */
export function followUpPacingStatusText(pacing, dailyCap, enabled) {
  const sent = `今天已发 ${pacing.sentToday} / ${dailyCap} 条`;
  if (!enabled) return `${sent} · 自动跟进没开`;
  const zone = pacing.timeZone && pacing.timeZone !== 'Asia/Shanghai' ? `（${pacing.timeZone}）` : '';
  if (pacing.phase === 'bad_tz') return `${sent} · 时区设置不对，不会发送`;
  if (pacing.phase === 'after') return `${sent} · 现在不在发送时段，明天 ${followUpSendHourStart} 点${zone}以后继续`;
  if (pacing.sentToday >= dailyCap) return `${sent} · 今天的条数发完了，明天继续`;
  if (pacing.phase === 'before') return `${sent} · 今天 ${pacing.startLabel}${zone ? zone : ' '}开始发`;
  return `${sent} · 今天 ${pacing.startLabel}${zone ? zone : ' '}开始发，每小时最多 ${pacing.hourlyCap} 条`;
}

// ---- 防对话循环（对面也是机器人时不能无限对聊烧 token）----

/** 单会话自动回复频控：滚动 1 小时 / 24 小时的硬上限，任何检测失灵时损失也被它封顶。 */
export const conversationReplyHourlyCap = 15;
export const conversationReplyDailyCap = 30;
/** 我方发出后多快收到回复算「秒回」，以及连续几轮秒回判定对面是机器人。真人不可能连续六轮 20 秒内接话。 */
export const quickReplyThresholdMs = 20_000;
export const quickReplyStrikeLimit = 6;
/** 对方最近几条消息正文完全相同判定复读（简陋 bot 的典型行为）。 */
export const repeatedInboundLimit = 4;
/** 触发任一检测后的会话静默时长。 */
export const loopSilenceMs = 24 * 3_600_000;

/**
 * 秒回连击计数。round = 我方一次发送 → 对方一次回复；同一次发送后的多条回复只记一击
 * （靠 quickCountedAtMs 记住「这次发送已经计过」）。慢回复（超过阈值）清零连击。
 */
export function updateQuickReplyStrikes(input) {
  if (input.lastSuccessAtMs === null || input.inboundAtMs <= input.lastSuccessAtMs) {
    // 我方还没发过 / 时间戳乱序：不计也不清（乱序多为补投）
    return { quickRounds: input.quickRounds, quickCountedAtMs: input.quickCountedAtMs, tripped: false, changed: false };
  }
  const latency = input.inboundAtMs - input.lastSuccessAtMs;
  if (latency >= quickReplyThresholdMs) {
    return { quickRounds: 0, quickCountedAtMs: null, tripped: false, changed: input.quickRounds !== 0 || input.quickCountedAtMs !== null };
  }
  if (input.quickCountedAtMs === input.lastSuccessAtMs) {
    // 同一次发送后的第二条秒回，不重复计击
    return { quickRounds: input.quickRounds, quickCountedAtMs: input.quickCountedAtMs, tripped: input.quickRounds >= quickReplyStrikeLimit, changed: false };
  }
  const quickRounds = input.quickRounds + 1;
  return { quickRounds, quickCountedAtMs: input.lastSuccessAtMs, tripped: quickRounds >= quickReplyStrikeLimit, changed: true };
}

/** 对方最近 limit 条消息正文完全相同（忽略首尾空白）→ 复读。不足 limit 条不算。 */
export function hasRepeatedInbound(messages, limit = repeatedInboundLimit) {
  const inbound = messages.filter((message) => !message.fromMe).slice(-limit);
  if (inbound.length < limit) return false;
  const first = (inbound[0].body || '').trim();
  return first.length > 0 && inbound.every((message) => (message.body || '').trim() === first);
}

/** 每天（滚动 24 小时）回复 AI 调用上限：REPLY_AI_DAILY_LIMIT 可调，非法值回退默认 500。 */
export function parseReplyAiDailyLimit(raw) {
  const value = Number(raw);
  return Number.isInteger(value) && value >= 1 ? value : 500;
}

// ---- 不自动回复的号码（老客户白名单） ----
// 老客户也在这个号上和你聊天，被发现是 AI 在回会很难收场：名单上的会话不自动回复、不自动跟进，你手动回复不受影响。

export const exclusionMaxEntries = 5000;
export const exclusionNoteMax = 120;

export function isLidChatId(chatId) {
  return typeof chatId === 'string' && /@lid$/i.test(chatId);
}

/** 号码形态的会话 ID（@c.us）直接取数字；@lid 隐藏号码返回 undefined，由调用方去 WAHA 换。 */
export function phoneFromChatId(chatId) {
  if (typeof chatId !== 'string' || !/@c\.us$/i.test(chatId)) return undefined;
  const digits = chatId.replace(/@c\.us$/i, '').replace(/\D/g, '');
  return digits.length >= 6 ? digits : undefined;
}

/** 号码规范化成纯数字（含国家码）：去掉空格、横线、括号、+ 号，00 国际前缀剥掉；6–15 位才算号码。 */
export function normalizeExclusionPhone(input) {
  let digits = String(input ?? '').replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2);
  return digits.length >= 6 && digits.length <= 15 ? digits : null;
}

/** 批量粘贴：一行一个号码，号码后可跟备注（空格、逗号、Tab 隔开都行）；认不出号码的行原样回报。 */
export function parseExclusionLines(text) {
  const entries = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of String(text ?? '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = /^\+?[\d\s\-().]+/.exec(line);
    const phone = match ? normalizeExclusionPhone(match[0]) : null;
    if (!phone) { invalid.push(line.slice(0, 60)); continue; }
    if (seen.has(phone)) continue;
    seen.add(phone);
    const note = line.slice(match[0].length).replace(/^[\s,，;；\t|]+/, '').trim().slice(0, exclusionNoteMax);
    entries.push({ phone, note });
  }
  return { entries, invalid };
}

/** 命中判定：会话 ID 全等（不分大小写），或号码相同。phone 为 undefined 时只比会话 ID。 */
export function exclusionMatches(entries, chatId, phone) {
  const lowered = String(chatId).toLowerCase();
  return entries.some((entry) => (entry.chatId != null && entry.chatId.toLowerCase() === lowered) || (phone !== undefined && entry.phone === phone));
}
