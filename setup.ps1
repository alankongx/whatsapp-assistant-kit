# WhatsApp 助手 · 初始化脚本（Windows PowerShell 5.1 / 7+）
# 作用：检查 Docker → 识别芯片架构 → 生成随机密钥写入 .env → 校验 compose 配置。
# 不会启动容器、不会连接 WhatsApp、不会在屏幕上打印任何密钥。
#
# 如果提示“禁止运行脚本”，在 PowerShell 里先执行：
#   Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
# 然后再运行：  .\setup.ps1

$ErrorActionPreference = 'Stop'
Set-Location -Path $PSScriptRoot

function Say($msg)  { Write-Host "[OK]  $msg" -ForegroundColor Green }
function Warn($msg) { Write-Host "[!]   $msg" -ForegroundColor Yellow }
function Die($msg)  { Write-Host "[ERR] $msg" -ForegroundColor Red; exit 1 }

# 1. Docker 是否可用
if (-not (Get-Command docker -ErrorAction SilentlyContinue)) {
  Die "没有找到 docker 命令。请先安装 Docker Desktop（需要 WSL2）：https://www.docker.com/products/docker-desktop/ ，安装、重启并启动 Docker Desktop 后重新运行本脚本。"
}
docker info *> $null
if ($LASTEXITCODE -ne 0) { Die "Docker 已安装但没有在运行。请打开 Docker Desktop，等待左下角显示 Engine running 后重新运行本脚本。" }
docker compose version *> $null
if ($LASTEXITCODE -ne 0) { Die "当前 Docker 缺少 compose 子命令，请升级 Docker Desktop 到最新版。" }
Say ("Docker 可用：" + ((docker --version) -replace ',.*', ''))

# 2. 芯片架构 → WAHA 镜像标签（WAHA 没有多架构镜像）
$WahaVersion = '2026.8.1'
$arch = $env:PROCESSOR_ARCHITECTURE
if ($env:PROCESSOR_ARCHITEW6432) { $arch = $env:PROCESSOR_ARCHITEW6432 }
switch ($arch) {
  'ARM64' { $WahaImage = "devlikeapro/waha:arm-$WahaVersion";    $ArchLabel = 'ARM64' }
  'AMD64' { $WahaImage = "devlikeapro/waha:latest-$WahaVersion"; $ArchLabel = 'AMD64（Intel / AMD）' }
  default { Die "无法识别的芯片架构：$arch" }
}
Say "芯片架构：$ArchLabel → 使用镜像 $WahaImage"

# 3. 生成 .env（已存在则不覆盖）
function New-RandomHex([int]$bytes) {
  $buffer = New-Object byte[] $bytes
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
  return (($buffer | ForEach-Object { $_.ToString('x2') }) -join '')
}
function New-RandomPassword([int]$length) {
  $chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
  $buffer = New-Object byte[] $length
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($buffer)
  return (($buffer | ForEach-Object { $chars[$_ % $chars.Length] }) -join '')
}

if (Test-Path .env) {
  Warn ".env 已存在，跳过生成（如需重新生成，请先手动删除 .env；注意这会让面板里已保存的 AI Key 失效）。"
} else {
  $wahaPort  = if ($env:WAHA_PORT)  { $env:WAHA_PORT }  else { '3000' }
  $panelPort = if ($env:PANEL_PORT) { $env:PANEL_PORT } else { '3001' }
  $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm'
  $lines = @(
    "# 由 setup.ps1 于 $stamp 生成。含密钥：不要分享、不要提交到 Git、不要贴进聊天。",
    "WAHA_IMAGE=$WahaImage",
    "WAHA_PORT=$wahaPort",
    "PANEL_PORT=$panelPort",
    "",
    "WAHA_API_KEY=$(New-RandomHex 32)",
    "WAHA_DASHBOARD_PASSWORD=$(New-RandomPassword 24)",
    "WHATSAPP_SWAGGER_PASSWORD=$(New-RandomPassword 24)",
    "PANEL_ENCRYPTION_KEY=$(New-RandomHex 32)",
    "WAHA_WEBHOOK_HMAC_KEY=$(New-RandomHex 32)",
    "",
    "WAHA_DASHBOARD_ENABLED=true",
    "WAHA_DASHBOARD_USERNAME=admin",
    "WHATSAPP_SWAGGER_ENABLED=true",
    "WHATSAPP_SWAGGER_USERNAME=admin",
    "WHATSAPP_RESTART_ALL_SESSIONS=false"
  )
  # 必须写成无 BOM 的 UTF-8 + LF，否则 docker compose 读不到第一行变量
  $content = ($lines -join "`n") + "`n"
  $utf8NoBom = New-Object System.Text.UTF8Encoding $false
  [System.IO.File]::WriteAllText((Join-Path $PSScriptRoot '.env'), $content, $utf8NoBom)
  Say "已生成 .env 并写入随机密钥（内容不显示）。"
}

# 4. 数据目录
New-Item -ItemType Directory -Force -Path data, sessions *> $null
Say "数据目录就绪：data\（面板 SQLite）、sessions\（WhatsApp 登录态）"

# 5. 校验 compose 配置
docker compose config -q
if ($LASTEXITCODE -ne 0) { Die "docker-compose.yml 配置校验失败，请把上面的报错发给你的 AI 助手。" }
Say "docker-compose.yml 配置校验通过。"

$panelPortValue = (Select-String -Path .env -Pattern '^PANEL_PORT=(\d+)').Matches[0].Groups[1].Value
if (-not $panelPortValue) { $panelPortValue = '3001' }
Write-Host ""
Write-Host "下一步（由你或你的 AI 助手执行）："
Write-Host "  1. docker compose up -d          # 首次会下载约 1.5 GB 镜像，请耐心等待"
Write-Host "  2. docker compose ps             # 两个服务都应为 running / Up"
Write-Host "  3. 浏览器打开 http://127.0.0.1:$panelPortValue"
Write-Host "  4. 在面板里点「创建 default」→「启动会话」→ 用手机 WhatsApp 扫码（这一步请本人操作）"
