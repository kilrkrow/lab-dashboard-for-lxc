<#
.SYNOPSIS
Builds dist-server/server.mjs and runs scripts/lxc/deploy-broker.sh on the container.

.DESCRIPTION
Uses the same deploy.env / environment variables as deploy.ps1:
  LXC_USER, LXC_HOST, LXC_SSH_KEY (optional), BROKER_REMOTE_DIR (default /opt/havenlab-broker).
Copies the bundle and the POSIX deploy script to a temp folder on the container, then runs
the script there. The script snapshots the DB, swaps, restarts, health-checks and rolls back.

  .\scripts\lxc\deploy-broker.ps1
  .\scripts\lxc\deploy-broker.ps1 -SkipBuild
  .\scripts\lxc\deploy-broker.ps1 -WhatIf
#>
param(
    [string]$LxcUser = $env:LXC_USER,
    [string]$LxcHost = $env:LXC_HOST,
    [string]$SshKey = $env:LXC_SSH_KEY,
    [string]$RemoteDir = $(if ($env:BROKER_REMOTE_DIR) { $env:BROKER_REMOTE_DIR } else { '/opt/havenlab-broker' }),
    [switch]$SkipBuild,
    [switch]$WhatIf
)
$ErrorActionPreference = 'Stop'
$root = Resolve-Path (Join-Path $PSScriptRoot '..\..')

$envFile = Join-Path $root 'deploy.env'
if (Test-Path -LiteralPath $envFile) {
    foreach ($line in Get-Content -LiteralPath $envFile) {
        if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*)$' -and -not [Environment]::GetEnvironmentVariable($Matches[1])) {
            switch ($Matches[1]) {
                'LXC_USER' { if (-not $LxcUser) { $LxcUser = $Matches[2] } }
                'LXC_HOST' { if (-not $LxcHost) { $LxcHost = $Matches[2] } }
                'LXC_SSH_KEY' { if (-not $SshKey) { $SshKey = $Matches[2] } }
                'BROKER_REMOTE_DIR' { if (-not $env:BROKER_REMOTE_DIR) { $RemoteDir = $Matches[2] } }
            }
        }
    }
}
if (-not $LxcHost) { throw 'Set LXC_HOST (deploy.env or environment); LXC_USER is optional when it is a Host entry in ~/.ssh/config.' }

if (-not $SkipBuild) {
    Push-Location $root
    try {
        npm run broker:bundle
        if ($LASTEXITCODE -ne 0) { throw 'broker:bundle failed' }
    } finally { Pop-Location }
}
$bundle = Join-Path $root 'dist-server/server.mjs'
$script = Join-Path $root 'scripts/lxc/deploy-broker.sh'
if (-not (Test-Path -LiteralPath $bundle)) { throw "missing $bundle" }

# RemoteDir is interpolated into a remote shell command: allow plain absolute paths only.
if ($RemoteDir -notmatch '^/[A-Za-z0-9._/-]+$') { throw "RemoteDir must be an absolute path of letters, digits, . _ - / only" }

$sshArgs = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15')
if ($SshKey) { $sshArgs += @('-i', $SshKey) }
$target = if ($LxcUser) { "$LxcUser@$LxcHost" } else { $LxcHost }
$stage = '/tmp/havenlab-deploy-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
$remote = "mkdir -p '$stage' && APP_DIR='$RemoteDir' sh '$stage/deploy-broker.sh' '$stage/server.mjs'; rc=`$?; rm -rf '$stage'; exit `$rc"

if ($WhatIf) {
    Write-Host "would copy server.mjs + deploy-broker.sh to ${target}:$stage and run the deploy into $RemoteDir"
    exit 0
}
ssh @sshArgs $target "mkdir -p '$stage'"
if ($LASTEXITCODE -ne 0) { throw 'ssh failed' }
scp @sshArgs $bundle $script "${target}:$stage/"
if ($LASTEXITCODE -ne 0) { throw 'scp failed' }
ssh @sshArgs $target $remote
exit $LASTEXITCODE
