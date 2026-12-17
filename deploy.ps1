# ============================================================
# jinglei-chat 本地部署入口（唯一本地脚本）— AGENTS §4.1 / §4.7
# 所有动作经 SSH 调用服务器 /data/jinglei-chat/deploy.sh，禁止手工 scp/docker 作为部署手段。
# 用法：powershell -File deploy.ps1 <action> [参数]
#   pack | zip                   本地打包源码为 dist/jinglei-chat.tgz
#   upload | copy                打包并 scp 到服务器 /tmp/jinglei-chat.tgz
#   stage                        服务器解包 tar（不发布）
#   app [-Build]                 服务器发布已 stage 的代码（cp+commit+recreate）
#   deploy [-Build]              上传 + stage + app + 部署末尾 acceptance 验收
#   oneclick [-Build]            上传 + 一键部署 + 部署末尾 acceptance 验收
#   acceptance                   仅跑本地 acceptance 验收（打生产真实环境）
#   status | logs [服务] [行]     运行控制/观察
#   start | stop | restart       （同服务器动作）
#   backup | restore <tag>       镜像备份/回滚
#   bbqh [tag]                   备份回滚一键（先 backup+backup-data 再 restore）
#   prune [-Duplicates]          服务器无引用镜像清理
#   verify                       服务器关键端点验收
#   backup-data                  服务器数据备份
#   precheck                     本地：测试活清单 --check + 全量单测（§2.5/§4.9）
# ============================================================
param(
  [Parameter(Mandatory=$true)][string]$Action,
  [string]$Arg1,
  [string]$Arg2,
  [switch]$Build,
  [switch]$Duplicates
)

$ErrorActionPreference = 'Stop'
$Root = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Root

$Server   = $env:DEPLOY_SSH_HOST
if (-not $Server) { $Server = 'root@192.168.1.25' }
$Remote   = $env:DEPLOY_REMOTE_DIR
if (-not $Remote) { $Remote = '/data/jinglei-chat' }
$Pkg      = Join-Path $Root 'dist/jinglei-chat.tgz'
$RemotePkg= '/tmp/jinglei-chat.tgz'

function Invoke-Remote([string]$cmd) {
  & ssh -o BatchMode=yes $Server $cmd
  if ($LASTEXITCODE -ne 0) { throw "远程命令失败: $cmd" }
}

function Invoke-Precheck {
  # §2.5/§4.9：发布前跑本地活清单校验 + 全量单测，任一失败中止发布。
  # Windows 下 node --test <目录> 会整目录当单文件跑挂（实测），必须显式枚举测试文件；
  # 集成测试按 §2.1(b) 仅在本机有 Docker 时加入。
  $nodeCmd = "$env:USERPROFILE\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
  if (-not $nodeCmd) { $nodeCmd = 'node' }
  if (-not (Test-Path $nodeCmd)) { $nodeCmd = 'node' }
  & $nodeCmd scripts/dev/gen-test-list.js --check
  if ($LASTEXITCODE -ne 0) { throw '测试活清单已过期，请先 node scripts/dev/gen-test-list.js' }
  $files = @(Get-ChildItem 'test/unit/*.test.js' | ForEach-Object { $_.FullName })
  if (Get-Command docker -ErrorAction SilentlyContinue) {
    $files += @(Get-ChildItem 'test/integration/*.test.js' | ForEach-Object { $_.FullName })
  } else {
    Write-Host 'SKIP: 本机无 Docker，跳过集成测试（§2.1b）'
  }
  & $nodeCmd --test @files
  if ($LASTEXITCODE -ne 0) { throw '本地单测失败，中止发布' }
  Write-Host 'OK: precheck 通过（活清单 + 单测）'
}

function Invoke-Acceptance {
  # §2.5：部署末尾自动对真实环境跑 acceptance 测试，失败即中止发布并保留现场
  # （不自动回滚；回滚用 deploy.ps1 bbqh/restore）。地址/账号环境变量注入：
  #   DEPLOY_URL                默认 https://trimdata.cn:2006
  #   TEST_USER/TEST_PASSWORD   临时测试账号（p40 内置兜底同值）
  #   DEPLOY_ACCEPTANCE_FILES   覆盖默认用例集（空格分隔，仓库相对路径）
  $nodeCmd = "$env:USERPROFILE\.workbuddy\binaries\node\versions\22.23.4-6\node.exe"
  if (-not (Test-Path $nodeCmd)) { $nodeCmd = 'node' }
  if (-not $env:DEPLOY_URL) { $env:DEPLOY_URL = 'https://trimdata.cn:2006' }
  if ($env:DEPLOY_ACCEPTANCE_FILES) {
    $files = @($env:DEPLOY_ACCEPTANCE_FILES -split '\s+' | ForEach-Object { Join-Path $Root $_ })
  } else {
    $files = @(Get-ChildItem "$Root/test/acceptance/deploy-smoke.test.js" | ForEach-Object { $_.FullName })
  }
  if ($files.Count -eq 0) { Write-Host 'SKIP: 无 acceptance 用例文件'; return }
  Write-Host "==> 部署末尾真实环境验收（acceptance）：$($env:DEPLOY_URL)"
  & $nodeCmd --test @files
  if ($LASTEXITCODE -ne 0) { throw 'acceptance 验收失败：发布中止，现场已保留（回滚：powershell -File deploy.ps1 bbqh）' }
  Write-Host 'OK: acceptance 验收通过'
}

function New-Package {
  $dir = Split-Path -Parent $Pkg
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  if (Test-Path $Pkg) { Remove-Item $Pkg -Force }
  # Dockerfile.overlay 是服务器侧产物，本机可能没有：按存在性过滤，避免 tar 整体失败
  # test/ 随包分发：部署末尾 acceptance（§2.5）要在宿主机 node --test 跑真实环境用例
  $paths = @('public','lib','integrations','scripts','test','server.js','package.json','package-lock.json','Dockerfile','docker-compose.yml','deploy.sh') |
    Where-Object { Test-Path (Join-Path $Root $_) }
  tar -czf $Pkg -C $Root @paths
  if ($LASTEXITCODE -ne 0) { throw '本地打包失败' }
  Write-Host "OK: $Pkg"
}

function Send-Package {
  New-Package
  & scp -o BatchMode=yes $Pkg "${Server}:${RemotePkg}"
  if ($LASTEXITCODE -ne 0) { throw '上传失败' }
  Write-Host "OK: 已上传 $RemotePkg"
}

switch ($Action.ToLower()) {
  'pack'        { New-Package }
  'zip'         { New-Package }   # §4.7 zip：pack 别名（同一打包语义）
  'upload'      { Send-Package }
  'copy'        { Send-Package }  # §4.7 copy：upload 别名（同一上传语义）
  'stage'       { Invoke-Remote "cd $Remote && bash deploy.sh stage $RemotePkg" }
  'app' {
    $flag = if ($Build) { '--build' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh app $flag"
  }
  'deploy' {
    Invoke-Precheck
    Send-Package
    Invoke-Remote "cd $Remote && bash deploy.sh stage $RemotePkg"
    $flag = if ($Build) { '--build' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh app $flag"
    Invoke-Acceptance
  }
  'oneclick' {
    Invoke-Precheck
    Send-Package
    Invoke-Remote "cd $Remote && bash deploy.sh stage $RemotePkg"
    $flag = if ($Build) { '--build' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh oneclick $flag"
    Invoke-Acceptance
  }
  'acceptance'  { Invoke-Acceptance }
  'status'      { Invoke-Remote "cd $Remote && bash deploy.sh status" }
  'logs'        { Invoke-Remote "cd $Remote && bash deploy.sh logs $Arg1 $Arg2" }
  'start'       { Invoke-Remote "cd $Remote && bash deploy.sh start" }
  'stop'        { Invoke-Remote "cd $Remote && bash deploy.sh stop" }
  'restart'     { Invoke-Remote "cd $Remote && bash deploy.sh restart" }
  'verify'      { Invoke-Remote "cd $Remote && bash deploy.sh verify" }
  'precheck'    { Invoke-Precheck }
  'backup'      { Invoke-Remote "cd $Remote && bash deploy.sh backup" }
  'backup-data' { Invoke-Remote "cd $Remote && bash deploy.sh backup-data" }
  'restore'     { Invoke-Remote "cd $Remote && bash deploy.sh restore $Arg1" }
  'bbqh'        { Invoke-Remote "cd $Remote && bash deploy.sh bbqh $Arg1" }
  'prune' {
    $flag = if ($Duplicates) { '--duplicates' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh prune $flag"
  }
  default { Write-Error "未知动作: $Action"; exit 1 }
}
