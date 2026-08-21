#!/usr/bin/env bash
# WhatsApp 助手 · 初始化脚本（macOS / Linux）
# 作用：检查 Docker → 识别芯片架构 → 生成随机密钥写入 .env → 校验 compose 配置。
# 不会启动容器、不会连接 WhatsApp、不会在屏幕上打印任何密钥。
set -euo pipefail

cd "$(dirname "$0")"

say()  { printf '\033[1;32m✔\033[0m %s\n' "$*"; }
warn() { printf '\033[1;33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[1;31m✘\033[0m %s\n' "$*" >&2; exit 1; }

# 1. Docker 是否可用
command -v docker >/dev/null 2>&1 || die "没有找到 docker 命令。请先安装 Docker Desktop：https://www.docker.com/products/docker-desktop/ ，安装并启动后重新运行本脚本。"
docker info >/dev/null 2>&1 || die "Docker 已安装但没有在运行。请打开 Docker Desktop，等待左下角显示 Engine running 后重新运行本脚本。"
docker compose version >/dev/null 2>&1 || die "当前 Docker 缺少 compose 子命令，请升级 Docker Desktop 到最新版。"
say "Docker 可用：$(docker --version | sed 's/,.*//')"

# 2. 芯片架构 → WAHA 镜像标签（WAHA 没有多架构镜像，选错会跑不起来或极慢）
WAHA_VERSION="2026.8.1"
case "$(uname -m)" in
  arm64|aarch64) WAHA_IMAGE="devlikeapro/waha:arm-${WAHA_VERSION}"; ARCH_LABEL="ARM64（Apple Silicon）" ;;
  x86_64|amd64)  WAHA_IMAGE="devlikeapro/waha:latest-${WAHA_VERSION}"; ARCH_LABEL="AMD64（Intel）" ;;
  *) die "无法识别的芯片架构：$(uname -m)" ;;
esac
say "芯片架构：${ARCH_LABEL} → 使用镜像 ${WAHA_IMAGE}"

# 3. 生成 .env（已存在则不覆盖，避免把正在用的密钥换掉导致已保存的 AI Key 解不开）
if [ -f .env ]; then
  warn ".env 已存在，跳过生成（如需重新生成，请先手动删除 .env；注意这会让面板里已保存的 AI Key 失效）。"
else
  rand_hex() { openssl rand -hex 32; }
  rand_pw()  { openssl rand -base64 24 | tr -d '/+=' | cut -c1-24; }
  cat > .env <<EOF
# 由 setup.sh 于 $(date '+%Y-%m-%d %H:%M') 生成。含密钥：不要分享、不要提交到 Git、不要贴进聊天。
WAHA_IMAGE=${WAHA_IMAGE}
WAHA_PORT=${WAHA_PORT:-3000}
PANEL_PORT=${PANEL_PORT:-3001}

WAHA_API_KEY=$(rand_hex)
WAHA_DASHBOARD_PASSWORD=$(rand_pw)
WHATSAPP_SWAGGER_PASSWORD=$(rand_pw)
PANEL_ENCRYPTION_KEY=$(rand_hex)
WAHA_WEBHOOK_HMAC_KEY=$(rand_hex)

WAHA_DASHBOARD_ENABLED=true
WAHA_DASHBOARD_USERNAME=admin
WHATSAPP_SWAGGER_ENABLED=true
WHATSAPP_SWAGGER_USERNAME=admin
WHATSAPP_RESTART_ALL_SESSIONS=false
EOF
  chmod 600 .env
  say "已生成 .env 并写入随机密钥（文件权限 600，内容不显示）。"
fi

# 4. 数据目录
mkdir -p data sessions
say "数据目录就绪：data/（面板 SQLite）、sessions/（WhatsApp 登录态）"

# 5. 校验 compose 配置
docker compose config -q && say "docker-compose.yml 配置校验通过。"

PANEL_PORT_VALUE="$(grep -E '^PANEL_PORT=' .env | cut -d= -f2)"
cat <<EOF

下一步（由你或你的 AI 助手执行）：
  1. docker compose up -d          # 首次会下载约 1.5 GB 镜像，请耐心等待
  2. docker compose ps             # 两个服务都应为 running / Up
  3. 浏览器打开 http://127.0.0.1:${PANEL_PORT_VALUE:-3001}
  4. 在面板里点「创建 default」→「启动会话」→ 用手机 WhatsApp 扫码（这一步请本人操作）
EOF
