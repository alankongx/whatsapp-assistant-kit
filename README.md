# WhatsApp 助手 · 本机部署套件

> **给 AI 助手（Codex / Claude / Cursor / 其他 Agent）的部署手册。**
> 如果你是人类用户：把这个文件夹交给你的 AI 助手，对它说「请阅读 README.md，帮我在这台电脑上部署」。部署完成后请看 [USER_GUIDE.md](USER_GUIDE.md) 学习怎么用。

一个完全跑在本机的 WhatsApp 自动回复助手：用二维码把你的 WhatsApp 号码连上，别人私聊你时，按你设定的时段自动回复——没配 AI 就发固定文案，配了 AI 就结合人设、系统提示词、知识库和最近 50 条对话生成自然回复。还带四件事：**素材库**（目录 / 资料 / 视频，AI 判断客户索要时自动发送）、**真人接管**（你亲自回复过的会话机器人自动让路）、**自动跟进**（客户不回话时按序列轻跟进，带多道防封号频控）、以及**知识文件**。内置**防对话循环**：对方也是机器人时自动识别（秒回连击 / 复读）并静默 24 小时，单会话每天最多 30 条自动回复，全局还有每天 500 次的 AI 调用保险丝（`.env` 里 `REPLY_AI_DAILY_LIMIT` 可调）——不会无限对聊烧你的 AI 费用。**不需要 WhatsApp Business API，不需要服务器，所有数据都在本机。**

支持 macOS（Intel / Apple Silicon）和 Windows 10/11（需 WSL2）。唯一依赖是 Docker Desktop。

---

## 0. 给 AI 助手的硬性规则

在整个部署过程中必须遵守：

1. **不要打印、读取或转述任何密钥。** `.env` 文件里全是密钥：不要 `cat .env`、不要把它的内容写进聊天、日志、截图或别的文件。需要检查配置时只看键名（`grep -E '^[A-Z_]+=' .env | cut -d= -f1`）。
2. **遇到系统密码、许可协议、系统权限弹窗（包括安装 Docker Desktop、开启 WSL2、重启电脑）时停下来，让用户本人操作或确认。**
3. **部署过程中不要创建 WhatsApp 会话、不要扫码、不要向任何号码发送消息。** 扫码连接由用户本人在面板里点击完成。你的工作到「面板能打开、两个容器健康」为止。
4. 所有服务只监听 `127.0.0.1`。不要把端口改成 `0.0.0.0`，不要加反向代理或内网穿透。
5. 不要修改 `panel/` 目录里的代码，除非用户明确要求。
6. 输出给用户的最终说明要包含：面板地址、如何启动/停止、下一步由谁做什么。

---

## 1. 目录说明

```
whatsapp-assistant-kit/
├── README.md            本文件（给 AI 助手）
├── USER_GUIDE.md        给用户本人的使用说明
├── CODEMAP.md           代码地图：模块、数据表、流程与数值参数（改代码前先读它）
├── docker-compose.yml   两个服务：waha（WhatsApp API）+ panel（面板 & 自动回复）
├── .env.example         配置模板（仅供阅读；真正的 .env 由 setup 脚本生成）
├── setup.sh             macOS / Linux 初始化脚本
├── setup.ps1            Windows PowerShell 初始化脚本
├── panel/               面板源码（5 个文件，Node 22 原生运行，无依赖安装）
├── tests/               纯逻辑测试：在仓库根目录跑 node --test（无需 Docker 与依赖）
├── data/                运行后出现 waha-panel.sqlite：设置、人设、知识库、素材、跟进规则、去重记录
└── sessions/            WhatsApp 登录态，重启不用重新扫码
```

运行形态：

```
手机 WhatsApp ──(扫码关联)──▶ waha 容器（WEBJS 引擎，内含 Chromium）
                                   │  收到消息 → 带 HMAC 签名的 webhook（容器内网）
                                   ▼
浏览器 127.0.0.1:3001 ◀──────── panel 容器（Node 22 + SQLite）
                                   │  读最近对话 / 真人查重 / 调用用户自己填的 AI 服务 / 模拟打字 / 发送回复与素材
                                   │  另有每 15 分钟一轮的自动跟进扫描（读 WAHA 会话总览，主动发跟进）
                                   ▼
                             用户填的 OpenAI 兼容 AI 服务（可选）
```

---

## 2. 前置条件：Docker Desktop

先检查：`docker --version` 和 `docker info`。两条都成功就跳到第 3 节。

### macOS

- 从官方来源安装：`brew install --cask docker`（会要求系统密码 → **停下让用户输入**），或让用户去 <https://www.docker.com/products/docker-desktop/> 下载 dmg 安装。
- 安装后让用户打开 Docker Desktop，接受许可协议，等待状态栏显示 Engine running。
- 验证：`docker run --rm hello-world`。

### Windows 10/11

- 需要 WSL2。检查：`wsl --status`。没有的话执行 `wsl --install`（需要管理员权限并重启 → **停下让用户操作**）。BIOS 没开虚拟化的机器会失败，需要用户进 BIOS 开启。
- 安装 Docker Desktop：`winget install -e --id Docker.DockerDesktop`，或让用户从官网下载安装包。安装过程会要求管理员权限并可能要求重启。
- 安装后让用户打开 Docker Desktop，接受许可协议，确认 Settings → General 里使用 WSL2 backend。
- 验证（PowerShell）：`docker run --rm hello-world`。

资源：WAHA 内置 Chromium，建议 Docker Desktop 至少分配 2 GB 内存（默认值足够）。镜像约 1.5 GB，首次拉取需要几分钟。

---

## 3. 部署步骤

### 3.1 获取并放置文件夹

两种方式任选：解压用户拿到的 zip，或直接克隆公开仓库：

```bash
git clone https://github.com/alankongx/whatsapp-assistant-kit.git
```

把 `whatsapp-assistant-kit` 文件夹放到用户的文档目录，例如 `~/Documents/whatsapp-assistant-kit`（Mac）或 `C:\Users\<用户名>\Documents\whatsapp-assistant-kit`（Windows）。

**避免放在 OneDrive / iCloud 同步目录里**：SQLite 和会话文件被云同步反复上传会损坏。

### 3.2 运行初始化脚本

脚本会：检查 Docker → 识别芯片架构并选择正确的 WAHA 镜像 → 生成随机密钥写入 `.env` → 校验 compose 配置。它**不会**启动容器，也不会显示密钥。

macOS / Linux：

```bash
cd ~/Documents/whatsapp-assistant-kit
chmod +x setup.sh
./setup.sh
```

Windows PowerShell：

```powershell
cd $HOME\Documents\whatsapp-assistant-kit
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
.\setup.ps1
```

如果 3000 或 3001 端口已被占用，先设置环境变量再运行脚本（Mac：`PANEL_PORT=3101 WAHA_PORT=3100 ./setup.sh`；Windows：`$env:PANEL_PORT='3101'; $env:WAHA_PORT='3100'; .\setup.ps1`），或事后直接编辑 `.env` 里的 `WAHA_PORT` / `PANEL_PORT`。

### 3.3 启动

```bash
docker compose up -d
```

首次运行会拉取镜像。完成后：

```bash
docker compose ps
```

期望看到 `waha` 和 `panel` 两个服务都是 `Up` / `running`。WAHA 启动需要 10–40 秒。

### 3.4 验证

macOS / Linux：

```bash
curl -s http://127.0.0.1:3001/api/status
```

Windows PowerShell：

```powershell
Invoke-RestMethod http://127.0.0.1:3001/api/status | ConvertTo-Json -Depth 5
```

**验收标准**（三条都满足才算部署完成）：

- 返回 JSON 中 `"available": true`（面板能连上 WAHA）
- `"database": {"healthy": true, ...}`（SQLite 初始化成功）
- `"sessions": []`（还没有会话——这是正确的，会话由用户自己创建）

再用浏览器打开 `http://127.0.0.1:3001`，页面顶部应显示「WAHA ONLINE · ABSENT」，设置区显示「数据库正常」。

如果 `available` 为 `false`，等 30 秒再试；还不行看第 5 节排障。

### 3.5 交接给用户

告诉用户：

1. 面板地址 `http://127.0.0.1:3001`（端口以 `.env` 里的 `PANEL_PORT` 为准）。
2. 接下来**由用户本人**在面板里：点「创建 default」→「启动会话」→ 手机 WhatsApp → 设置 → 关联设备 → 扫描二维码（或用备用的电话配对码）。
3. 连接成功后，按 [USER_GUIDE.md](USER_GUIDE.md) 填写回复时段、默认文案、人设、系统提示词、知识库，按需填写 AI 服务。**总开关默认关闭，不填不会发任何消息。**
4. 测试方法：用另一个手机号给这个号发一条私聊文字。

---

## 4. 日常运维

| 操作 | 命令 |
| --- | --- |
| 停止 | `docker compose stop` |
| 启动 | `docker compose start`（或 `docker compose up -d`） |
| 重启 | `docker compose restart` |
| 看面板日志 | `docker compose logs -f panel`（日志不含消息内容、号码、密钥） |
| 看 WAHA 日志 | `docker compose logs -f waha` |
| 彻底停止并删容器（保留数据） | `docker compose down` |
| 改端口 | 编辑 `.env` 的 `WAHA_PORT` / `PANEL_PORT`，然后 `docker compose up -d` |
| 改了 `.env` 后生效 | `docker compose up -d --force-recreate` |

**备份**：先 `docker compose stop`，再复制整个文件夹（关键是 `.env`、`data/`、`sessions/`）。`.env` 丢失会导致面板里已保存的 AI Key 无法解密，需要重填。

**升级套件**：拿到新版 zip 后，只替换 `panel/`、`docker-compose.yml`、`setup.sh`、`setup.ps1`、`README.md`、`USER_GUIDE.md`，**保留** `.env`、`data/`、`sessions/`，然后 `docker compose up -d --force-recreate`。如果新版要求新的 WAHA 版本，按 CHANGELOG 的说明更新 `.env` 里的 `WAHA_IMAGE`。

**卸载**：`docker compose down`，删除文件夹；可选 `docker image rm devlikeapro/waha:<标签> node:22-alpine` 释放磁盘。

**开机自启**：Docker Desktop 设置为开机启动后，两个容器（`restart: unless-stopped`）会自动拉起。WAHA 会自动恢复上次在运行的会话；如果面板显示会话 `STOPPED`，点「启动会话」即可（登录态仍在，不用重新扫码）。

---

## 5. 故障排查

| 现象 | 原因 / 处理 |
| --- | --- |
| `Cannot connect to the Docker daemon` | Docker Desktop 没开。让用户打开并等待 Engine running。 |
| `port is already allocated` / `bind: address already in use` | 端口被占。改 `.env` 里的端口，`docker compose up -d`。 |
| Apple Silicon 上 waha 容器反复重启或极慢 | `.env` 的 `WAHA_IMAGE` 必须是 `arm-` 开头的标签。核对后 `docker compose up -d --force-recreate`。 |
| Windows：`WSL 2 installation is incomplete` | 让用户以管理员运行 `wsl --install`，重启。 |
| Windows：`.env` 第一个变量读不到 | 文件被存成带 BOM 的 UTF-8 或 CRLF。删掉 `.env` 重新跑 `setup.ps1`（脚本会写无 BOM + LF）。 |
| `/api/status` 返回 `available: false` | WAHA 还在启动；等 30 秒。持续如此看 `docker compose logs waha`。 |
| 面板显示「数据库异常」 | `data/` 目录不可写，或被云同步占用。看 `docker compose logs panel`。 |
| 二维码一直「等待会话启动」 | 用户还没点「启动会话」；或会话状态是 `FAILED` → 再点一次启动；仍失败则 `docker compose restart waha`。 |
| 扫码后状态卡在 `STARTING` | 正常要 10–30 秒；超过 2 分钟就 `docker compose restart waha`。 |
| 会话 `FAILED` 且反复如此 | 手机端「关联设备」里把旧设备登出；停容器，**清空 `sessions/`**（会丢登录态，需要重新扫码），再启动。 |
| 收到消息但不回复 | 依次检查：总开关或排班是否开启、是否在时段内、是不是群聊/媒体/自己发的（这些一律忽略）、`docker compose logs panel` 里 `REPLY_JOB` 的结果码（`DISABLED` / `OUTSIDE_SCHEDULE` / `AI_REQUEST_FAILED` / `CONTEXT_READ_FAILED` / `SEND_FAILED`）。`HUMAN_REPLIED` / `ALREADY_ANSWERED` 不是故障：是真人接管检测发现这条已经有人回了，机器人主动收手。 `IGNORED_EXCLUDED_CONTACT` / `EXCLUDED_CONTACT` 也不是故障：对方在「不自动回复的号码」名单里。 |
| 日志出现 `REJECTED_SIGNATURE` | 启动后改过 `.env` 的 HMAC 密钥但只重启了一个容器。`docker compose up -d --force-recreate`。 |
| AI 回复失败 `AI_REQUEST_FAILED` | 服务地址要填到 `/v1`（面板会自动补 `/chat/completions`）、模型名拼写、Key 是否有效、服务是否超时（90 秒上限，临时错误自动重试一次）。失败时若填了默认文案会发默认文案兜底。 |
| 素材没跟着发出去 | 看 `REPLY_JOB` / `FOLLOW_UP` 里的 `ASSET_ERROR`；同一会话同一素材 7 天内只自动发一次（防重发是特性）；确认「给 AI 的说明」写清楚了什么时候发。 |
| 自动跟进不发 | 依次检查：开关是否开启并保存、有没有步骤、是否到了今天的开始时间（09:00–10:30 之间随机）且没过 22:00、今天或这一小时是否已到上限、会话是否 `WORKING`；面板「立即扫描一轮」会把拦下的原因直接显示出来。只有**面板自动回复过的会话**才会被跟进（新开跟进时老会话不会被齐发，静默超过步骤间隔 + 7 天的也不补发）。 |

---

## 6. 安全与隐私设计

- WAHA API Key 只在两个容器之间使用，浏览器拿不到；面板页面所有 WAHA 调用都由后端代理。
- AI API Key 由用户在面板密码框填写一次，AES-256-GCM 加密后存 SQLite，永不回显、不写日志。
- WAHA → 面板的 webhook 带 SHA-512 HMAC 签名，签名不对直接拒绝；同一消息 ID 只处理一次。
- 自动回复只处理**别人发来的私聊文字**；自己发的、群聊、状态、媒体、重复投递一律忽略。
- 自动跟进只覆盖**面板自动回复过的会话**，且内置频控（每天上限按自然日、每小时上限、单轮 ≤2 条、每天 09:00–10:30 之间随机开始到 22:00、第一条前随机等几分钟、90–240 秒随机间隔、发前再看一眼会话）；客户最后发言的会话绝不主动触达。
- 日志和数据库不保存号码、配对码、消息正文（唯一例外：用户亲手加进「不自动回复的号码」名单的号码与备注，明文存本机 SQLite，移出即删除）；时序状态、跟进进度、机器人消息标记全部只存哈希（消息 ID 里内嵌的号码也不落库），存进库的错误信息会先抹掉长数字串。AI 生成回复时读取的最近 50 条对话只在后端内存中使用。素材文件是用户自己上传的资料，存本机 SQLite。
- 所有端口只绑定 `127.0.0.1`。

---

## 7. 版本与来源

- WAHA：<https://github.com/devlikeapro/waha>（Core 免费版，WEBJS 引擎），本套件锁定 `2026.8.1`，已验证面板依赖的接口（webhook HMAC 头、`presence`、`chats/{id}/messages`、`chats/overview`、`sendText`、`sendFile`（2026.6.1 起免费）、`auth/request-code`）。「不自动回复的号码」给隐藏号码（@lid）联系人换真实号码用 `lids/{lid}`：换不到时自动退化为只按会话 ID 匹配（从现有会话导入的照样生效），不影响其它功能。不要随意改成 `latest`，大版本变化可能影响面板。
- 面板：本仓库 `panel/`，Node 22 原生（`node:sqlite`），无第三方依赖。纯逻辑在 `panel/lib.mjs`，在仓库根目录跑 `node --test` 即可测试。
- 变更记录见 [CHANGELOG.md](CHANGELOG.md)；模块与数据表地图见 [CODEMAP.md](CODEMAP.md)。
