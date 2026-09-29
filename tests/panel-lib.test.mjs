// panel/lib.mjs 纯逻辑的覆盖：仓库根目录跑 node --test，无需任何依赖。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  aiChatCompletionsUrl,
  assetMimeForFilename,
  assetPromptSection,
  defaultWeeklySchedule,
  exclusionMatches,
  extractAssetMarkers,
  extractWahaMessageId,
  followUpDecision,
  followUpSpacingMs,
  isLidChatId,
  isPermanentAiError,
  isPrivateChatId,
  isWithinFollowUpWindow,
  isWithinSchedule,
  normalizeExclusionPhone,
  normalizeFollowUpDailyCap,
  normalizeFollowUpSteps,
  normalizeSchedule,
  parseExclusionLines,
  phoneFromChatId,
  replyDelayPlan,
  scrubIdentifiers,
  toSeconds,
  typingDurationMs,
  hasRepeatedInbound,
  parseReplyAiDailyLimit,
  quickReplyStrikeLimit,
  updateQuickReplyStrikes,
} from '../panel/lib.mjs';

// ---- 素材协议 ----

test('extractAssetMarkers 剥出第一个有效编号并清理正文', () => {
  const result = extractAssetMarkers('好的，目录发你。\n<<send:2>>', 3);
  assert.equal(result.index, 2);
  assert.equal(result.text, '好的，目录发你。');
});

test('extractAssetMarkers 忽略超范围编号、多余标记只取第一个有效的', () => {
  const result = extractAssetMarkers('看这份。<<send:9>> <<send:1>><<send:2>>', 2);
  assert.equal(result.index, 1);
  assert.equal(result.text, '看这份。');
});

test('extractAssetMarkers 没有标记时原样返回', () => {
  const result = extractAssetMarkers('随便聊聊', 2);
  assert.equal(result.index, undefined);
  assert.equal(result.text, '随便聊聊');
});

test('assetPromptSection 空素材返回空串、有素材列出编号', () => {
  assert.equal(assetPromptSection([]), '');
  const section = assetPromptSection([{ name: '目录', description: '客户要产品目录时发' }, { name: '报价', description: '' }]);
  assert.match(section, /1\. 目录 —— 客户要产品目录时发/);
  assert.match(section, /2\. 报价\n/);
  assert.match(section, /<<send:编号>>/);
});

test('assetMimeForFilename 只认白名单扩展名', () => {
  assert.equal(assetMimeForFilename('catalog.PDF'), 'application/pdf');
  assert.equal(assetMimeForFilename('demo.mp4'), 'video/mp4');
  assert.equal(assetMimeForFilename('a.exe'), undefined);
  assert.equal(assetMimeForFilename('noext'), undefined);
});

// ---- 跟进判定 ----

const steps = [
  { id: 's1', afterHours: 48, mode: 'template', template: 'hi', assetId: null },
  { id: 's2', afterHours: 72, mode: 'ai', template: '', assetId: null },
];
const hoursAgo = (hours) => Math.floor(Date.now() / 1000) - hours * 3600;

test('followUpDecision 客户最后发言：绝不跟进，已走步骤清零', () => {
  assert.deepEqual(followUpDecision({ steps, stage: 0, stopped: false, lastMessageFromMe: false, lastMessageAt: hoursAgo(100) }), { action: 'skip', reason: 'waiting_reply' });
  assert.deepEqual(followUpDecision({ steps, stage: 1, stopped: false, lastMessageFromMe: false, lastMessageAt: hoursAgo(100) }), { action: 'reset' });
});

test('followUpDecision 我方最后发言且到点：发对应步骤', () => {
  const decision = followUpDecision({ steps, stage: 0, stopped: false, lastMessageFromMe: true, lastMessageAt: hoursAgo(49) });
  assert.equal(decision.action, 'send');
  assert.equal(decision.stepIndex, 0);
  assert.equal(decision.step.id, 's1');
});

test('followUpDecision 未到点 / 已停 / 步骤走完 / 冷启动过期都跳过', () => {
  assert.equal(followUpDecision({ steps, stage: 0, stopped: false, lastMessageFromMe: true, lastMessageAt: hoursAgo(47) }).reason, 'not_due');
  assert.equal(followUpDecision({ steps, stage: 0, stopped: true, lastMessageFromMe: true, lastMessageAt: hoursAgo(100) }).reason, 'stopped');
  assert.equal(followUpDecision({ steps, stage: 2, stopped: false, lastMessageFromMe: true, lastMessageAt: hoursAgo(100) }).reason, 'done');
  // 48h 间隔 + 7 天补发窗口 = 216h；静默 300h 的老会话不补发
  assert.equal(followUpDecision({ steps, stage: 0, stopped: false, lastMessageFromMe: true, lastMessageAt: hoursAgo(300) }).reason, 'expired');
});

test('followUpDecision 第二步按第二个间隔算', () => {
  assert.equal(followUpDecision({ steps, stage: 1, stopped: false, lastMessageFromMe: true, lastMessageAt: hoursAgo(71) }).reason, 'not_due');
  assert.equal(followUpDecision({ steps, stage: 1, stopped: false, lastMessageFromMe: true, lastMessageAt: hoursAgo(73) }).action, 'send');
});

test('isWithinFollowUpWindow 只放行 09:00–22:00，无效时区拒绝', () => {
  const at = (hourUtc) => new Date(Date.UTC(2026, 0, 15, hourUtc, 30));
  // Asia/Shanghai = UTC+8：北京时间 10:30 允许，23:30 与 05:30 拒绝
  assert.equal(isWithinFollowUpWindow('Asia/Shanghai', at(2)), true);
  assert.equal(isWithinFollowUpWindow('Asia/Shanghai', at(15)), false);
  assert.equal(isWithinFollowUpWindow('Asia/Shanghai', at(21)), false);
  assert.equal(isWithinFollowUpWindow('No/Such_Zone'), false);
});

test('followUpSpacingMs 落在 90–240 秒', () => {
  assert.equal(followUpSpacingMs(() => 0), 90_000);
  assert.equal(followUpSpacingMs(() => 0.999999), 239_999);
});

test('normalizeFollowUpSteps 校验间隔、方式、话术与素材引用', () => {
  const assetIds = new Set(['a1']);
  const ok = normalizeFollowUpSteps([{ id: 'x', afterHours: 48, mode: 'template', template: 'hi', assetId: 'a1' }], assetIds);
  assert.equal(ok[0].assetId, 'a1');
  assert.throws(() => normalizeFollowUpSteps([{ afterHours: 2, mode: 'template', template: 'hi' }]), /间隔/);
  assert.throws(() => normalizeFollowUpSteps([{ afterHours: 48, mode: 'template', template: '  ' }]), /话术/);
  assert.throws(() => normalizeFollowUpSteps([{ afterHours: 48, mode: 'ai', template: '', assetId: 'ghost' }], assetIds), /素材不存在/);
  assert.throws(() => normalizeFollowUpSteps(Array.from({ length: 6 }, () => ({ afterHours: 48, mode: 'ai', template: '' }))), /最多/);
  // AI 模式允许空话术
  assert.equal(normalizeFollowUpSteps([{ afterHours: 48, mode: 'ai', template: '' }])[0].mode, 'ai');
});

test('normalizeFollowUpDailyCap 越界报错', () => {
  assert.equal(normalizeFollowUpDailyCap(10), 10);
  assert.throws(() => normalizeFollowUpDailyCap(0));
  assert.throws(() => normalizeFollowUpDailyCap(101));
  assert.throws(() => normalizeFollowUpDailyCap(1.5));
});

// ---- 排班 ----

test('normalizeSchedule 修正非法时间、保留启用位', () => {
  const raw = defaultWeeklySchedule().map((entry, index) => ({ ...entry, enabled: index === 0, start: index === 0 ? '25:00' : entry.start }));
  const normalized = normalizeSchedule(raw);
  assert.equal(normalized[0].enabled, true);
  assert.equal(normalized[0].start, '09:00');
  assert.throws(() => normalizeSchedule([]));
});

test('isWithinSchedule 支持跨午夜时段', () => {
  const schedule = defaultWeeklySchedule();
  // 2026-01-14 是周三；周三 22:00–02:00 跨午夜
  schedule[2] = { day: '周三', enabled: true, start: '22:00', end: '02:00' };
  const wednesdayNight = new Date(Date.UTC(2026, 0, 14, 15, 0)); // 北京时间周三 23:00
  const thursdaySmallHours = new Date(Date.UTC(2026, 0, 14, 17, 0)); // 北京时间周四 01:00
  const thursdayMorning = new Date(Date.UTC(2026, 0, 14, 23, 0)); // 北京时间周四 07:00
  assert.equal(isWithinSchedule(schedule, 'Asia/Shanghai', wednesdayNight), true);
  assert.equal(isWithinSchedule(schedule, 'Asia/Shanghai', thursdaySmallHours), true);
  assert.equal(isWithinSchedule(schedule, 'Asia/Shanghai', thursdayMorning), false);
});

// ---- 杂项 ----

test('isPrivateChatId 认 @c.us 与 @lid，拒绝群和状态', () => {
  assert.equal(isPrivateChatId('123@c.us'), true);
  assert.equal(isPrivateChatId('abc@lid'), true);
  assert.equal(isPrivateChatId('123@g.us'), false);
  assert.equal(isPrivateChatId('status@broadcast'), false);
  assert.equal(isPrivateChatId(null), false);
});

test('toSeconds 毫秒归一成秒', () => {
  assert.equal(toSeconds(1_700_000_000), 1_700_000_000);
  assert.equal(toSeconds(1_700_000_000_123), 1_700_000_000);
  assert.equal(toSeconds('bogus'), 0);
});

test('extractWahaMessageId 兼容字符串与 WEBJS 对象形态', () => {
  assert.equal(extractWahaMessageId({ id: 'plain' }), 'plain');
  assert.equal(extractWahaMessageId({ id: { _serialized: 'true_123@c.us_ABC' } }), 'true_123@c.us_ABC');
  assert.equal(extractWahaMessageId({ id: { id: 'inner' } }), 'inner');
  assert.equal(extractWahaMessageId({}), undefined);
});

test('replyDelayPlan 热对话 1–5 秒、冷对话 20–100 秒', () => {
  const hot = replyDelayPlan(Date.now() - 60_000, Date.now(), () => 0);
  assert.equal(hot.hot, true);
  assert.equal(hot.delayMs, 1_000);
  const cold = replyDelayPlan(undefined, Date.now(), () => 0.999999);
  assert.equal(cold.hot, false);
  assert.ok(cold.delayMs >= 20_000 && cold.delayMs <= 100_000);
});

test('typingDurationMs 有上下界', () => {
  assert.ok(typingDurationMs('a', () => 0) >= 900);
  assert.ok(typingDurationMs('好'.repeat(4000), () => 0.999999) <= 15_000);
});

test('aiChatCompletionsUrl 补全路径、剥掉查询串', () => {
  assert.equal(aiChatCompletionsUrl('https://api.example.com/v1'), 'https://api.example.com/v1/chat/completions');
  assert.equal(aiChatCompletionsUrl('https://api.example.com/v1/chat/completions?x=1'), 'https://api.example.com/v1/chat/completions');
  assert.throws(() => aiChatCompletionsUrl('ftp://nope'));
});

test('isPermanentAiError 认配置类错误，放过临时错误', () => {
  assert.equal(isPermanentAiError('Incorrect API key provided (HTTP 401)'), true);
  assert.equal(isPermanentAiError('insufficient_quota'), true);
  assert.equal(isPermanentAiError('rate limit exceeded, retry after 20s'), false);
  assert.equal(isPermanentAiError('TIMEOUT after 90s'), false);
});

test('scrubIdentifiers 抹掉长数字串并截断', () => {
  assert.equal(scrubIdentifiers('chat 8613800001111@c.us not found'), 'chat …@c.us not found');
  assert.equal(scrubIdentifiers('x'.repeat(500)).length, 200);
  assert.equal(scrubIdentifiers(null), '');
});

test('秒回连击：20 秒内回复计一击，连续六击触发', () => {
  let state = { quickRounds: 0, quickCountedAtMs: null };
  for (let round = 1; round <= quickReplyStrikeLimit; round += 1) {
    const sentAt = round * 100_000;
    const result = updateQuickReplyStrikes({ ...state, lastSuccessAtMs: sentAt, inboundAtMs: sentAt + 5_000 });
    state = { quickRounds: result.quickRounds, quickCountedAtMs: result.quickCountedAtMs };
    assert.equal(result.quickRounds, round);
    assert.equal(result.tripped, round >= quickReplyStrikeLimit);
  }
});

test('同一次发送后的多条秒回只记一击；慢回复清零；我方没发过不计不清', () => {
  const first = updateQuickReplyStrikes({ quickRounds: 0, quickCountedAtMs: null, lastSuccessAtMs: 1_000_000, inboundAtMs: 1_010_000 });
  assert.equal(first.quickRounds, 1);
  const second = updateQuickReplyStrikes({ quickRounds: 1, quickCountedAtMs: first.quickCountedAtMs, lastSuccessAtMs: 1_000_000, inboundAtMs: 1_013_000 });
  assert.equal(second.quickRounds, 1);
  assert.equal(second.changed, false);
  const slow = updateQuickReplyStrikes({ quickRounds: 5, quickCountedAtMs: 900_000, lastSuccessAtMs: 1_000_000, inboundAtMs: 1_025_000 });
  assert.equal(slow.quickRounds, 0);
  const noSend = updateQuickReplyStrikes({ quickRounds: 5, quickCountedAtMs: null, lastSuccessAtMs: null, inboundAtMs: 1_000_000 });
  assert.equal(noSend.quickRounds, 5);
  assert.equal(noSend.changed, false);
});

test('复读检测：对方最近 4 条正文完全相同才触发', () => {
  const inbound = (body, timestamp) => ({ id: `m${timestamp}`, timestamp, fromMe: false, body });
  const outbound = (body, timestamp) => ({ id: `o${timestamp}`, timestamp, fromMe: true, body });
  assert.equal(hasRepeatedInbound([outbound('hi', 1), inbound('Buy now!', 2), inbound('Buy now!', 3), inbound(' Buy now! ', 4), inbound('Buy now!', 5)]), true);
  assert.equal(hasRepeatedInbound([inbound('Buy now!', 1), inbound('Buy now!', 2), inbound('Hello', 3), inbound('Buy now!', 4)]), false);
  assert.equal(hasRepeatedInbound([inbound('Buy now!', 1), inbound('Buy now!', 2), inbound('Buy now!', 3)]), false);
});

test('REPLY_AI_DAILY_LIMIT 解析：默认 500，非法值回退', () => {
  assert.equal(parseReplyAiDailyLimit(undefined), 500);
  assert.equal(parseReplyAiDailyLimit('800'), 800);
  assert.equal(parseReplyAiDailyLimit('0'), 500);
  assert.equal(parseReplyAiDailyLimit('abc'), 500);
});

// ---- 不自动回复的号码（老客户白名单） ----

test('白名单号码规范化：去符号、剥 00 前缀，6–15 位才算', () => {
  assert.equal(normalizeExclusionPhone('+86 138-0013-8000'), '8613800138000');
  assert.equal(normalizeExclusionPhone('0086 13800138000'), '8613800138000');
  assert.equal(normalizeExclusionPhone('12345'), null);
  assert.equal(normalizeExclusionPhone('1234567890123456'), null);
});

test('白名单批量文本：备注保留、同批去重、认不出的行回报', () => {
  const { entries, invalid } = parseExclusionLines('+86 138 0013 8000 张总\n\n+1 415-555-0100, Mike\n8613800138000 重复\n忘了号码');
  assert.deepEqual(entries, [{ phone: '8613800138000', note: '张总' }, { phone: '14155550100', note: 'Mike' }]);
  assert.deepEqual(invalid, ['忘了号码']);
});

test('白名单命中：会话 ID 全等（不分大小写）或号码相同；@lid 换不到号码只比会话 ID', () => {
  const entries = [{ phone: '8613800138000', chatId: null }, { phone: null, chatId: '123456789012345@lid' }];
  assert.equal(exclusionMatches(entries, '8613800138000@c.us', phoneFromChatId('8613800138000@c.us')), true);
  assert.equal(exclusionMatches(entries, '123456789012345@LID', undefined), true);
  assert.equal(exclusionMatches(entries, '999@lid', '8613800138000'), true);
  assert.equal(exclusionMatches(entries, '999@lid', undefined), false);
  assert.equal(isLidChatId('999@lid'), true);
  assert.equal(phoneFromChatId('999@lid'), undefined);
});
