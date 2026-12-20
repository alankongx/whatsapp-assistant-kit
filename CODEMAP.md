# CODEMAP

人和 Agent 动手改代码之前先读这份地图。部署流程见 `README.md`，用户使用说明见 `USER_GUIDE.md`。
**铁律：改了模块 / 路由 / 数据表 / 数值参数，同一个 commit 里把这份地图改到位。**

## 总览

本机 Docker 双容器：`waha`（WhatsApp HTTP API，WEBJS 引擎，锁 `2026.8.1`）+ `panel`（Node 22 原生单进程，`node:sqlite`，**零第三方依赖**）。面板既是 Web UI（127.0.0.1:3001）也是全部自动化引擎：webhook 收消息 → 排自动回复任务；进程内定时器每 15 分钟扫一轮自动跟进。所有数据在 `data/waha-panel.sqlite` 与 `sessions/`。

单会话架构：只管理名为 `default` 的一个 WAHA 会话，所有表都不带账号维度。

## 文件

```
panel/
  server.mjs   HTTP 服务 + 两套引擎（自动回复 / 自动跟进）+ 素材库 + 数据库 schema 与迁移
  lib.mjs      纯逻辑：排班、拟人节奏、素材协议、跟进判定、AI 地址与错误分类、白名单号码规范化与命中判定（不碰库不发请求）
  index.html   单页面板：会话连接 / 回复设置 / 不自动回复的号码 / 素材库 / 自动跟进
  app.js       前端逻辑（原生 JS，无框架）；跟进步骤编辑器持有内存态，后台刷新只更新计数不覆盖编辑
  styles.css   单主题样式。注意：列表容器的 grid 轨道一律 minmax(0,1fr)，flex 里的 select 要 min-width:0，
               否则长素材名（120 字）会按 min-content 撑破视口——这个坑修过一次，别退回去
tests/
  panel-lib.test.mjs  lib.mjs 的覆盖；仓库根目录跑 node --test
setup.sh / setup.ps1  初始化：查 Docker、选镜像架构、生成 .env 随机密钥
docker-compose.yml    waha + panel；webhook 走容器内网 http://panel:3001/webhooks/waha
```

## panel/server.mjs 模块顺序

| 区块 | 职责 |
| --- | --- |
| schema | 建表 + `ensureColumn()` 加列迁移；启动时把遗留 QUEUED/RUNNING 任务标 `ABANDONED`（内存定时器不在了） |
| WAHA 调用 | `waha()` 带超时（默认 30s，overview/messages 60s，sendFile 120s）；`sendText` / `sendFile` / `chatsOverview` / `readChatMessages`（过滤媒体与空正文、时间升序） |
| AI | `buildSystemPrompt(settings, context, extra[])` 回复与跟进共用骨架；`generateAiReplyWithRetry` 临时错误重试一次、永久错误（`isPermanentAiError`）不重试 |
| 素材库 | CRUD + `sendAsset`（上传→base64 附件；外链→按 send_mode 发链接或发附件）+ `sendAssetWithGuards`（7 天防重发、失败不拖垮正文、记机器人标记） |
| 真人接管 | `recordBotMessage`（只存哈希）/ `botMessageMatcher`（回看 48h；查询失败返回 null，调用方跳过判定宁可多答）/ `markHumanReply`（只前移） |
| 自动回复 | `processWebhookEvent`（过滤 + 去重 + 门禁）→ `scheduleReplyJob`（真人接管窗口内改兜底延迟，否则冷热延迟）→ `runReplyJob`（门禁复查 → 读上下文 → 真人查重① → AI/默认文案 → 剥素材标记 → 打字模拟 → 真人查重② → 发送 → 跟发素材 → 记账） |
| 不自动回复的号码 | 老客户白名单：`isExcludedLocally`（只查本地：会话 ID 或 @c.us 号码，webhook 用，不等 WAHA）/ `isChatExcluded`（完整判定：@lid 会话在名单有手填号码时经 `resolveChatPhone` 去 WAHA `lids/{lid}` 换号码，进程内缓存，**换不到当作不在名单照常回复**；命中回填会话 ID）；`addExclusions`（手填文本 / 从会话导入，导入时 @lid 换号码并发 6、总共最多 20 秒）、`exclusionCandidates`（会话总览最多 1000 个）；路由 `/api/exclusions`（GET / POST）、`/api/exclusions/candidates`、`/api/exclusions/:uuid`（DELETE） |
| 自动跟进 | `runFollowUpSweep`（互斥；顺路清 7 天前的机器人标记）→ 门禁 `followUpGate` → 会话总览 → 逐会话 `followUpDecision` → `sendFollowUp`（AI 失败回落模板；发送失败返回 aborted 中止本轮）；`/api/follow-up/run-now` 先做门禁预检把拦截原因返回给前端。**v1.4.0 发送节奏**：门禁按 `followUpWindowState`（每天 09:00 + 0～90 分钟开始，种子 = 本机暗号算的值）和 `followUpSweepBudget`（自然日上限 / 每小时上限 / 每轮 2 条）拦，原因多了 BEFORE_START / HOURLY_CAP_REACHED / BAD_TIMEZONE；这一轮第一条前随机等 0～5 分钟；发前 `followUpQuietCheck` 取判定那条之后的消息（`followUpStillQuiet`），有新的就跳过记 SKIPPED_NOT_QUIET；`followUpView` 带 `pacing` + `statusText` 给状态行。回滚 `WA_FOLLOWUP_PACING=off`（compose 传入） |
| 路由 | 静态文件用 `import.meta.dirname`（容器内 /app、本机测试都对）；素材路由 `/api/assets/:uuid(/file)` |

## 数据表（data/waha-panel.sqlite）

| 表 | 内容 |
| --- | --- |
| `settings` | 单行：开关、排班、文案、人设、提示词、知识库、AI 连接、`human_takeover_minutes` / `human_fallback_minutes`（加列一律走 `ensureColumn`） |
| `secret_settings` | AI Key（AES-256-GCM，密钥 = PANEL_ENCRYPTION_KEY 的 sha256） |
| `knowledge_documents` | 知识文件（.txt/.md ≤1MB） |
| `dedupe_records` | webhook 消息去重（键 = 哈希） |
| `processing_records` | 结果码流水（同时打进 console → docker logs；detail 只放代码不放号码正文） |
| `reply_jobs` | 回复任务（QUEUED/RUNNING/SENT/CANCELLED/FAILED/ABANDONED + failure_code） |
| `reply_timing_state` | 每会话最近一次成功发送时间（热对话判定；**兼当自动跟进的会话资格表**——有行才允许跟进） |
| `human_reply_state` | 每会话最近一次真人回复时间（接管窗口判定；独立成表因为老表 last_success_at NOT NULL） |
| `bot_messages` | 系统发出消息的标记：`message_id_hash` + `body_hash`（fromMe 无标记 = 真人；跟进扫描时清 7 天前的） |
| `assets` / `asset_sends` | 素材（上传存 BLOB / 外链存 URL；send_mode 仅外链有意义）；发送记录（同会话同素材 7 天防重发） |
| `follow_up_rules` | 单行：enabled、steps JSON、daily_cap |
| `follow_up_states` | 每会话跟进进度：stage / stopped（客户回复 → stage 清零） |
| `follow_up_sends` | 每次跟进发送日志（频控计数：今天 / 最近 60 分钟 / 滚动 24h，+ 面板「最近跟进」展示；error 先 `scrubIdentifiers` 抹长数字） |
| `conversation_guard` | 防对话循环：秒回连击计数（quick_rounds / quick_counted_at）+ 静默截止（silenced_until） |
| `reply_exclusions` | 不自动回复的号码（老客户白名单）：`phone` 纯数字 / `chat_id` 会话 ID（含 @lid），至少一个非空、各自唯一；`note` 备注；`source` manual / chats。**面板里唯一明文存号码的表**，只存用户亲手加进来的 |
| `ai_calls` | 每次回复 AI 调用（含跟进生成、含失败尝试）；日预算按滚动 24h 计数，跟进扫描时清 7 天前的 |

所有 `conversation_hash` = HMAC-SHA256(PANEL_ENCRYPTION_KEY, `default:<chatId>`)；换加密密钥会使全部时序/进度状态失联（等于从零开始，不算数据损坏）。

## 关键流程与设计取舍

- **真人查重两道**：任务开跑读上下文查一次（这条之后已有我方回复 → `HUMAN_REPLIED`/`ALREADY_ANSWERED` 取消），AI 生成 + 打字模拟耗时不短，发送前再查最近 5 条。判定表读不到时跳过判定——宁可多答一句，不能因判定挂了漏回。
- **读不到上下文**：配了 AI 就不回（`CONTEXT_READ_FAILED`，宁可漏回不发不知所云的话）；没配 AI 发默认文案不受影响。
- **AI 失败回落默认文案**，`replySource` 仍记 `DEFAULT_REPLY`；没配默认文案才 `FAILED`。
- **跟进会话资格 = reply_timing_state 有行**（面板成功发过消息的会话）。这是 lead-dashboard「只跟已建线索」在没有线索概念的本机版里的等价物：保证朋友家人的私聊永远不会被跟进。资格行也会由跟进发送本身刷新（markConversationSuccess），使客户随即回复时按热对话节奏接上。
- **跟进是扫描制不是定时器制**：每轮用 WAHA 会话总览现算该发谁，重启零损失、天然幂等；代价是最长延迟一个扫描周期（15 分钟），对以「天」计的跟进无感。
- **白名单三道拦截**：webhook 收信（`IGNORED_EXCLUDED_CONTACT`，只查本地）→ 回复任务到点（`EXCLUDED_CONTACT`，这里才为 @lid 去 WAHA 换号码，也拦住排队期间刚加进名单的）→ 跟进扫描逐会话判定（哪怕加名单前已有跟进资格）。真人手动回复不受影响。
- **素材编号按创建时间升序**，与系统提示词里的列表一致；任务执行中用构建提示词时捕获的同一份列表，中途增删素材不会串位。

## 数值参数集中表

| 参数 | 值 | 所在 |
| --- | --- | --- |
| 冷 / 热对话延迟 | 20–100s / 1–5s（热窗口 30 分钟） | lib `replyDelayPlan` |
| 打字模拟 | 每字 55–100ms，0.9–15s 封顶 | lib `typingDurationMs` |
| AI 超时 / 重试 / max_tokens | 90s / 临时错误重试 1 次（间隔 3s）/ 15000 | server `aiTimeoutMs` 等 |
| 上下文条数 | 50 | server `contextLimit` |
| 真人接管窗口 / 兜底延迟 | 默认 60 分钟（0=关）/ 默认 10 分钟（+0–60s 随机） | settings 两列 |
| 机器人标记回看 / 保留 | 48h / 7 天 | server `botMessageMatcher` / sweep 清理 |
| 素材上限 / 类型 / 防重发 | 15MB / pdf jpg jpeg png webp mp4 / 同会话同素材 7 天 | lib `asset*` |
| 跟进步骤 | ≤5 步；间隔 4h–90 天；话术 ≤2000 字 | lib `followUp*` |
| 跟进频控 | 每天上限默认 10（≤100），按面板时区自然日数；每天开始 09:00 + 0～90 分钟、22:00 停；每小时 max(2, ⌈每天上限 ÷ 6⌉)；单轮 ≤2；第一条前随机等 0～5 分钟；条间 90–240s；`WA_FOLLOWUP_PACING=off` 回到 24h 滚动 / 09:00 整 / 单轮 ≤5 / 不先等 | lib `followUpPacing` 等 |
| 跟进扫描 | 启动后 2 分钟首扫，之后每 15 分钟；会话总览取 200 条 | server `followUpSweep*` |
| 冷启动保护 | 过点 7 天不补发 | lib `followUpFireWindowHours` |
| 防循环·会话频控 | 单会话滚动 1h ≤15 条、24h ≤30 条 | lib `conversationReply*Cap` |
| 防循环·秒回判机器人 | <20s 计一击（同次发送多条只记一击），连续 6 击静默 24h | lib `quickReply*` |
| 防循环·复读 | 对方最近 4 条正文完全相同 → 静默 24h | lib `repeatedInboundLimit` |
| 回复 AI 日预算 | 滚动 24h 上限默认 500（REPLY_AI_DAILY_LIMIT，compose 传入）；超限只发默认话术 | lib `parseReplyAiDailyLimit` |
| 不自动回复名单 | 每个面板最多 5000 条；导入候选最多 1000 个会话；@lid→号码缓存换到 24h / 换不到 10 分钟 | lib `exclusionMaxEntries` / server `lidHitTtlMs` 等 |
| webhook / 知识文件 / JSON 体积 | 2MB / 1MB / 200KB | server `readBuffer` / `readJson` |

## 结果码速查（processing_records / reply_jobs / follow_up_sends）

- 回复任务：`QUEUED`(HOT_DELAY/COLD_DELAY/HUMAN_WAIT_DELAY) → `SENT` | `CANCELLED`(DISABLED / OUTSIDE_SCHEDULE / EXCLUDED_CONTACT / HUMAN_REPLIED / ALREADY_ANSWERED / NO_REPLY_TEXT) | `FAILED`(CONTEXT_READ_FAILED / AI_REQUEST_FAILED / SEND_FAILED / REPLY_JOB_FAILED) | `ABANDONED`(RESTARTED)
- webhook：`IGNORED_*`（NOT_MESSAGE / SELF / NON_PRIVATE / NON_TEXT / NO_MESSAGE_ID / DUPLICATE / EXCLUDED_CONTACT / DISABLED / OUTSIDE_SCHEDULE / SILENCED / BOT_SUSPECTED / LOOP_GUARDED）
- 防循环：`LOOP_GUARD`(BOT_SUSPECTED / REPEATED_INBOUND=静默 24h)；`REPLY_JOB` 的 `AI_BUDGET_EXHAUSTED`（日预算耗尽改发默认话术）；任务取消码新增 `REPEATED_INBOUND`
- 跟进 run-now 拦截原因：`ALREADY_RUNNING` / `DISABLED` / `NO_STEPS` / `OUTSIDE_WINDOW` / `CAP_REACHED` / `SESSION_NOT_WORKING`
- 素材：`ASSET_ERROR`（跟发失败不影响正文结果）

## 开发约定

- `lib.mjs` 只放纯函数，动它先在仓库根目录跑 `node --test`；带库、带 HTTP 的逻辑一律在 `server.mjs`。
- UI 改动要自测遮挡与溢出：DOM 测量（可点元素两两重叠、内容撑破容器、超出视口右缘），至少过 1600/1120/1000/820/640/520/390 这些宽度，并用 120 字长素材名做极端内容。
- 操作反馈显示在对应按钮附近的 `.inline-status`，不要塞进页面底部的全局错误框。
- 隐私红线：号码、消息正文、原始消息 ID 不落库不进日志；新入库的错误信息先过 `scrubIdentifiers`。
- 升级 WAHA 版本前对照 README §7 列出的接口清单逐个验证。
