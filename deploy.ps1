# ============================================================
# jinglei-chat 本地部署入口（唯一本地脚本）— AGENTS §4.1 / §4.7
# 所有动作经 SSH 调用服务器 /data/webth/deploy.sh，禁止手工 scp/docker 作为部署手段。
# 用法：powershell -File deploy.ps1 <action> [参数]
#   pack                         本地打包源码为 dist/jinglei-chat.tgz
#   upload                       打包并 scp 到服务器 /tmp/jinglei-chat.tgz
#   deploy [-Build]              上传 + 服务器 stage + app（依赖变加 -Build）
#   oneclick [-Build]            上传 + 一键部署 + verify
#   status | logs [服务] [行]     运行控制/观察
#   start | stop | restart       （同服务器动作）
#   backup | restore <tag>       镜像备份/回滚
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
if (-not $Remote) { $Remote = '/data/webth' }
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

function New-Package {
  $dir = Split-Path -Parent $Pkg
  New-Item -ItemType Directory -Force -Path $dir | Out-Null
  if (Test-Path $Pkg) { Remove-Item $Pkg -Force }
  # Dockerfile.overlay 是服务器侧产物，本机可能没有：按存在性过滤，避免 tar 整体失败
  $paths = @('public','lib','integrations','scripts','server.js','package.json','package-lock.json','Dockerfile','docker-compose.yml','deploy.sh') |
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
  'upload'      { Send-Package }
  'stage'       { Invoke-Remote "cd $Remote && bash deploy.sh stage $RemotePkg" }
  'deploy' {
    Invoke-Precheck
    Send-Package
    Invoke-Remote "cd $Remote && bash deploy.sh stage $RemotePkg"
    $flag = if ($Build) { '--build' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh app $flag"
  }
  'oneclick' {
    Invoke-Precheck
    Send-Package
    Invoke-Remote "cd $Remote && bash deploy.sh stage $RemotePkg"
    $flag = if ($Build) { '--build' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh oneclick $flag"
  }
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
  'prune' {
    $flag = if ($Duplicates) { '--duplicates' } else { '' }
    Invoke-Remote "cd $Remote && bash deploy.sh prune $flag"
  }
  default { Write-Error "未知动作: $Action"; exit 1 }
}
