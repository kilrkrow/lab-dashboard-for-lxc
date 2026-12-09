<#
.SYNOPSIS
One command: deploy the inbox (broker + static site) to the LXC, check it, and roll back on failure.

.DESCRIPTION
Run from a clean, current checkout of main on Windows (PowerShell 5.1 or 7):

  .\scripts\lxc\deploy-inbox.ps1 -DryRun     # reads only, prints every step, changes nothing
  .\scripts\lxc\deploy-inbox.ps1             # the real deploy

Settings come from parameters, environment variables or deploy.env (gitignored), all with the
same names the other deploy scripts use. Nothing private is stored in this repo.

  LXC_HOST      ssh target. A Host entry from your ~/.ssh/config works (then leave LXC_USER empty).
  LXC_USER      optional user (only when LXC_HOST is a plain address)
  LXC_PATH      static web root on the container
  LXC_SSH_KEY   optional path to your private key file. It is only handed to ssh as -i; this
                script never opens, copies or prints it. Without it ssh uses your ssh config/agent.
  BROKER_REMOTE_DIR   broker folder on the container (default /opt/havenlab-broker)
  DEPLOY_PVE_HOST + DEPLOY_CTID   optional: ssh name of the Proxmox host and the container id.
                Both set = a Proxmox snapshot is taken first. Otherwise a tar backup is used.
  DEPLOY_REMOTE_BACKUP_DIR   where the tar and DB backups go on the container
  DEPLOY_LOG_DIR   folder for the full log (default D:\_dev\_scratch when it exists, else temp)

Order: PREFLIGHT (nothing is touched) -> BACKUP -> BROKER -> STATIC -> CHECKS. Any failure after
the first change restores the static site (restore.ps1), the previous broker program, the database
and the env file, restarts the service and re-checks the old version.

The last output line is exactly one of:
  PASS inbox <version>
  FAIL <step>: <reason> (rolled back: yes|no)
The full log has no secret values: .env is only checked for variable NAMES, key files are never read.
#>
[CmdletBinding()]
param(
    [string]$LxcUser = $env:LXC_USER,
    [string]$LxcHost = $env:LXC_HOST,
    [string]$LxcPath = $env:LXC_PATH,
    [string]$SshKey = $env:LXC_SSH_KEY,
    [string]$RemoteDir = $env:BROKER_REMOTE_DIR,
    [string]$PveHost = $env:DEPLOY_PVE_HOST,
    [string]$Ctid = $env:DEPLOY_CTID,
    [string]$RemoteBackupDir = $env:DEPLOY_REMOTE_BACKUP_DIR,
    [string]$LogDir = $env:DEPLOY_LOG_DIR,
    [string]$ServiceName = 'havenlab-broker',
    [int]$WebPort = 80,
    [string]$Branch = 'main',
    [int]$MinRemoteFreeMB = 400,
    [int]$MinLocalFreeMB = 500,
    [switch]$DryRun,
    # Redeploy even when the container already reports this version.
    [switch]$Force,
    # Run from a local, not-yet-pushed branch (for local QA before a push). The checkout must still
    # be clean and must contain origin/main; the branch name is not checked.
    [switch]$AllowLocal,
    # Values for broker .env lines that are missing on the container (existing lines are never changed).
    # INBOX_ALLOWED_ORIGINS: this key; if absent, the origin of HAVEN_URL, only when HAVEN_URL is https.
    [string]$InboxAllowedOrigins = $env:INBOX_ALLOWED_ORIGINS,
    # INBOX_DATA_DIR: this key; default /var/lib/havenlab-inbox.
    [string]$InboxDataDir = $env:INBOX_DATA_DIR,
    [string]$HavenUrl = $env:HAVEN_URL
)
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path

# ── settings from deploy.env (gitignored), same rule as deploy-broker.ps1 ──────────────────────
$envFile = Join-Path $root 'deploy.env'
if (Test-Path -LiteralPath $envFile) {
    foreach ($line in Get-Content -LiteralPath $envFile) {
        if ($line -match '^\s*([A-Z_]+)\s*=\s*(.*?)\s*$' -and -not [Environment]::GetEnvironmentVariable($Matches[1])) {
            $v = $Matches[2]
            switch ($Matches[1]) {
                'LXC_USER' { if (-not $LxcUser) { $LxcUser = $v } }
                'LXC_HOST' { if (-not $LxcHost) { $LxcHost = $v } }
                'LXC_PATH' { if (-not $LxcPath) { $LxcPath = $v } }
                'LXC_SSH_KEY' { if (-not $SshKey) { $SshKey = $v } }
                'BROKER_REMOTE_DIR' { if (-not $RemoteDir) { $RemoteDir = $v } }
                'DEPLOY_PVE_HOST' { if (-not $PveHost) { $PveHost = $v } }
                'DEPLOY_CTID' { if (-not $Ctid) { $Ctid = $v } }
                'DEPLOY_REMOTE_BACKUP_DIR' { if (-not $RemoteBackupDir) { $RemoteBackupDir = $v } }
                'DEPLOY_LOG_DIR' { if (-not $LogDir) { $LogDir = $v } }
                'INBOX_ALLOWED_ORIGINS' { if (-not $InboxAllowedOrigins) { $InboxAllowedOrigins = $v } }
                'INBOX_DATA_DIR' { if (-not $InboxDataDir) { $InboxDataDir = $v } }
                'HAVEN_URL' { if (-not $HavenUrl) { $HavenUrl = $v } }
            }
        }
    }
}
if (-not $RemoteDir) { $RemoteDir = '/opt/havenlab-broker' }
if (-not $RemoteBackupDir) { $RemoteBackupDir = '/var/backups/havenlab-inbox' }

$script:Stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmmss')
$script:Step = 'preflight'
$script:Touched = @{ data = $false; broker = $false; static = $false; envcopy = $false; env = $false }
$script:StageDir = $null
$script:StaticBackupDir = $null
$script:LogFile = $null
$script:Old = @{}
$script:Facts = @{}
$script:DbBackup = 'none'
$script:Expected = ''

# ── logging (no secret values: the key path and password-like pairs are redacted) ─────────────
function Get-LogFile {
    $dir = $LogDir
    if (-not $dir) { $dir = if (Test-Path -LiteralPath 'D:\_dev\_scratch') { 'D:\_dev\_scratch' } else { [System.IO.Path]::GetTempPath() } }
    try { New-Item -ItemType Directory -Force -Path $dir | Out-Null } catch { $dir = [System.IO.Path]::GetTempPath() }
    return (Join-Path $dir ("homelab-inbox-deploy-{0}.log" -f (Get-Date).ToString('yyyyMMdd-HHmmss')))
}
function Protect-Text([string]$s) {
    if ($SshKey) { $s = $s.Replace($SshKey, '<key>') }
    foreach ($h in @($LxcHost, $PveHost)) { if ($h -and $h.Length -ge 3) { $s = $s.Replace($h, '<host>') } }
    return ($s -replace '(?i)\b(password|passwd|passcode|secret|token|api[_-]?key)\b(\s*[=:]\s*)\S+', '$1$2<redacted>')
}
function Write-Log([string]$msg) {
    $line = '{0} {1}' -f (Get-Date).ToString('HH:mm:ss'), (Protect-Text $msg)
    if ($script:LogFile) { [System.IO.File]::AppendAllText($script:LogFile, $line + [Environment]::NewLine, (New-Object System.Text.UTF8Encoding($false))) }
}
function Say([string]$msg) { Write-Host $msg; Write-Log $msg }
function Stop-Step([string]$step, [string]$reason) { throw ('STEP|{0}|{1}' -f $step, ($reason -replace '[\r\n]+', ' ')) }

# ── ssh plumbing: BatchMode only; the key file path is passed to ssh and never opened here ────
function Get-SshArgs {
    $a = @('-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', '-o', 'PreferredAuthentications=publickey')
    if ($SshKey) { $a += @('-i', $SshKey, '-o', 'IdentitiesOnly=yes') }
    return $a
}
$script:Target = if ($LxcUser) { "$LxcUser@$LxcHost" } else { $LxcHost }

function Invoke-Native([string]$File, [string[]]$ArgList) {
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $File @ArgList 2>&1 | ForEach-Object { "$_" }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    return [pscustomobject]@{ Code = [int]$code; Lines = @($out) }
}

# Runs a POSIX sh script on the target. Values travel as quoted assignments; the script itself
# travels base64 encoded and is piped into sh, so there is no shell quoting to get wrong and no
# temp file is written on the container. Returns @@key=value facts.
function Invoke-Remote([string]$Label, [string]$Body, [hashtable]$Vars = @{}, [string]$To = $script:Target) {
    $pre = New-Object System.Text.StringBuilder
    foreach ($k in $Vars.Keys) {
        $val = [string]$Vars[$k]
        if ($val -notmatch '^[A-Za-z0-9._/@:=+,-]*$') { Stop-Step $script:Step "unsafe value for $k" }
        [void]$pre.Append("$k='$val'`n")
    }
    $text = (($pre.ToString() + $Body) -replace "`r`n", "`n")
    $b64 = [Convert]::ToBase64String([System.Text.Encoding]::UTF8.GetBytes($text))
    # The script is piped straight into sh: no temp file is written on the container (dry run stays read-only).
    $cmd = 'echo ' + $b64 + ' | base64 -d | sh'
    $r = Invoke-Native 'ssh' ((Get-SshArgs) + @($To, $cmd))
    $facts = @{}
    foreach ($l in $r.Lines) {
        if ($l -match '^@@([a-z_0-9]+)=(.*)$') { $facts[$Matches[1]] = $Matches[2] }
        Write-Log "  [$Label] $l"
    }
    return [pscustomobject]@{ Code = $r.Code; Facts = $facts; Lines = $r.Lines }
}

# Runs another PowerShell script of this repo as a child process (its exit code is the result).
function Invoke-Child([string]$Label, [string]$File, [string[]]$ArgList) {
    $exe = (Get-Process -Id $PID).Path
    $pre = @('-NoProfile')
    if ($env:OS -eq 'Windows_NT') { $pre += @('-ExecutionPolicy', 'Bypass') }
    $r = Invoke-Native $exe ($pre + @('-File', $File) + $ArgList)
    foreach ($l in $r.Lines) { Write-Log "  [$Label] $l" }
    return $r
}

# ── remote scripts ────────────────────────────────────────────────────────────────────────────
$RS_COMMON = @'
envf="$APP/.env"
data_dir() { sed -n 's/^INBOX_DATA_DIR=//p' "$envf" 2>/dev/null | tail -n 1 | tr -d "\"'"; }
svc_user() { systemctl show -p User "$SVC" 2>/dev/null | sed 's/^User=//'; }
safe_dir() { case "$1" in /*) case "$1" in *[!A-Za-z0-9._/-]*) return 1;; esac; return 0;; esac; return 1; }
'@

$RS_FACTS = $RS_COMMON + "`n" + @'
echo "@@node=$(node -v 2>/dev/null || echo none)"
if [ -f "$envf" ]; then echo "@@env_file=1"; else echo "@@env_file=0"; fi
miss=""
for n in INBOX_DATA_DIR BROKER_BIND INBOX_ALLOWED_ORIGINS; do
  c=$(awk -v n="$n" '$0 ~ "^[[:space:]]*(export[[:space:]]+)?" n "[[:space:]]*=" { c++ } END { print c+0 }' "$envf" 2>/dev/null)
  if [ "${c:-0}" -gt 0 ]; then :; else miss="$miss $n"; fi
done
echo "@@env_missing=${miss# }"
# BROKER_BIND: only its state leaves the container (missing | loopback | other), never the value.
if grep -Eq "^[[:space:]]*(export[[:space:]]+)?BROKER_BIND[[:space:]]*=" "$envf" 2>/dev/null; then
  b=$(awk -v n=BROKER_BIND 'match($0, "^[[:space:]]*(export[[:space:]]+)?" n "[[:space:]]*=") { val=substr($0, RLENGTH+1) } END { print val }' "$envf")
  b=$(printf '%s' "$b" | tr -d '\r' | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/^"//' -e 's/"$//' -e "s/^'//" -e "s/'$//")
  if [ "$b" = "127.0.0.1" ]; then echo "@@bind_state=loopback"; else echo "@@bind_state=other"; fi
else echo "@@bind_state=missing"; fi
if [ -f "$APP/.env.pre-inbox" ]; then echo "@@pre_existed=1"; else echo "@@pre_existed=0"; fi
d=$(data_dir)
dok=0
if safe_dir "$d"; then case "$d" in "$WEBROOT"|"$WEBROOT"/*) ;; *) dok=1;; esac; fi
echo "@@datadir_ok=$dok"
freemb() { p="$1"; while [ ! -d "$p" ] && [ "$p" != / ]; do p=$(dirname "$p"); done; df -Pk "$p" 2>/dev/null | awk 'NR==2{print int($4/1024)}'; }
min=999999999
for p in "$WEBROOT" "$APP" "$BKDIR" "${d:-/}"; do f=$(freemb "$p"); if [ -n "$f" ] && [ "$f" -lt "$min" ]; then min=$f; fi; done
echo "@@free_min_mb=$min"
echo "@@svc_active=$(systemctl is-active "$SVC" 2>/dev/null || true)"
if [ -L "$APP/server.mjs" ]; then echo "@@prog=link"; echo "@@prog_target=$(readlink "$APP/server.mjs")"
elif [ -f "$APP/server.mjs" ]; then echo "@@prog=file"; echo "@@prog_target="
else echo "@@prog=none"; echo "@@prog_target="; fi
if [ -n "$d" ] && [ -f "$d/inbox.db" ]; then echo "@@db=1"; else echo "@@db=0"; fi
if command -v nginx >/dev/null 2>&1; then if nginx -t >/dev/null 2>&1; then echo "@@nginx=ok"; else echo "@@nginx=fail"; fi; else echo "@@nginx=none"; fi
if [ -d "$WEBROOT" ] && [ -w "$WEBROOT" ]; then echo "@@web_writable=1"; else echo "@@web_writable=0"; fi
'@

$RS_PROBE = @'
WEBPORT="$WEBPORT" node <<'JS'
const base = 'http://127.0.0.1:' + process.env.WEBPORT;
const get = async (p) => { try { const r = await fetch(base + p, { redirect: 'manual' }); return { c: r.status, b: await r.text() }; } catch { return { c: 0, b: '' }; } };
(async () => {
  const root = await get('/');
  console.log('@@web_code=' + root.c);
  console.log('@@root_marker=' + (root.b.includes('id="root"') ? 1 : 0));
  const m = root.b.match(/src="(\/assets\/[^"]+\.js)"/);
  let chip = 'none', asset = 0;
  if (m) { const a = await get(m[1]); asset = a.c === 200 ? 1 : 0; const v = a.b.match(/Haven Lab dashboard v([0-9A-Za-z.+-]+)/); if (v) chip = v[1]; }
  console.log('@@asset_ok=' + asset);
  console.log('@@chip=' + chip);
  const h = await get('/api/health');
  let hv = 'none';
  try { const j = JSON.parse(h.b); if (j.ok && j.version) hv = String(j.version).replace(/[^0-9A-Za-z.+-]/g, ''); } catch { /* old broker: no health route */ }
  console.log('@@health_code=' + h.c);
  console.log('@@health_version=' + hv);
  console.log('@@auth_code=' + (await get('/api/auth/state')).c);
  console.log('@@inbox_code=' + (await get('/api/inbox/badge')).c);
})();
JS
echo "@@svc_active=$(systemctl is-active "$SVC" 2>/dev/null || true)"
'@

# Copies .env to .env.pre-inbox BEFORE any .env edit, and records whether that copy existed before.
$RS_ENVCOPY = $RS_COMMON + "`n" + @'
if [ -f "$APP/.env.pre-inbox" ]; then echo "@@pre_existed=1"; else echo "@@pre_existed=0"; fi
cp -p "$envf" "$APP/.env.pre-inbox" && chmod 600 "$APP/.env.pre-inbox" || { echo "env copy failed"; exit 1; }
echo "@@env_copy=1"
'@

# Appends only the broker .env lines that are missing. Existing lines are never rewritten.
# ADD_* = 1 means "add this line if it is still missing". Values arrive as quoted assignments.
$RS_ENVADD = $RS_COMMON + "`n" + @'
[ -f "$envf" ] || { echo "no .env"; exit 1; }
has() { c=$(awk -v n="$1" '$0 ~ "^[[:space:]]*(export[[:space:]]+)?" n "[[:space:]]*=" { c++ } END { print c+0 }' "$envf" 2>/dev/null); [ "${c:-0}" -gt 0 ]; }
added=""
add_line() {
  if [ -s "$envf" ] && [ -n "$(tail -c 1 "$envf")" ]; then printf '\n' >> "$envf" || return 1; fi
  printf '%s=%s\n' "$1" "$2" >> "$envf" || return 1
  added="$added $1"
}
if [ "$ADD_DATA" = 1 ] && ! has INBOX_DATA_DIR; then add_line INBOX_DATA_DIR "$NEW_DATA" || exit 1; fi
if [ "$ADD_BIND" = 1 ] && ! has BROKER_BIND; then add_line BROKER_BIND 127.0.0.1 || exit 1; fi
if [ "$ADD_ORIGINS" = 1 ] && ! has INBOX_ALLOWED_ORIGINS; then add_line INBOX_ALLOWED_ORIGINS "$NEW_ORIGINS" || exit 1; fi
echo "@@env_added=${added# }"
'@

# Undo for changes to .env and its .env.pre-inbox copy when the broker itself was not touched:
# put .env back from .env.pre-inbox, then drop the copy if this run created it. No service restart.
$RS_ENVUNDO = $RS_COMMON + "`n" + @'
if [ -f "$APP/.env.pre-inbox" ]; then
  if cp -p "$APP/.env.pre-inbox" "$envf"; then echo "@@env_restored=1"; else echo "@@env_restored=0"; exit 1; fi
  if [ "$PREEXISTED" = 0 ]; then rm -f "$APP/.env.pre-inbox" && echo "@@pre_removed=1"; fi
else echo "@@env_restored=no_copy"; fi
exit 0
'@

$RS_BACKUP = $RS_COMMON + "`n" + @'
mkdir -p "$BKDIR" && chmod 700 "$BKDIR" || { echo "backup dir not writable"; exit 1; }
d=$(data_dir)
if safe_dir "$d"; then
  out=$(INBOX_DATA_DIR="$d" node "$STAGE/server.mjs" inbox backup-raw "$BKDIR/inbox-$STAMP.db" 2>&1) || { echo "db backup failed"; exit 1; }
  case "$out" in none) echo "@@db_backup=none";; *) echo "@@db_backup=$BKDIR/inbox-$STAMP.db";; esac
else echo "data dir not usable"; exit 1; fi
if [ "$METHOD" = tar ]; then
  tar -czf "$BKDIR/tree-$STAMP.tgz" -C / --exclude='.env' --exclude='.env.*' --exclude='releases' "${WEBROOT#/}" "${APP#/}" || { echo "tar failed"; exit 1; }
  [ -s "$BKDIR/tree-$STAMP.tgz" ] && tar -tzf "$BKDIR/tree-$STAMP.tgz" >/dev/null || { echo "tar verify failed"; exit 1; }
  chmod 600 "$BKDIR/tree-$STAMP.tgz"
  echo "@@tar=$BKDIR/tree-$STAMP.tgz"
fi
'@

$RS_DATA = $RS_COMMON + "`n" + @'
d=$(data_dir)
safe_dir "$d" || { echo "data dir not usable"; exit 1; }
u=$(svc_user)
if [ ! -d "$d" ]; then
  mkdir -p "$d" && chmod 700 "$d" || exit 1
  if [ -n "$u" ] && [ "$u" != root ] && [ "$(id -u)" = 0 ]; then chown "$u" "$d" || exit 1; fi
  echo "@@data_dir=created"
else
  chmod 700 "$d"; echo "@@data_dir=existing"
fi
find "$d" -maxdepth 1 -type f -exec chmod 600 {} + 2>/dev/null
exit 0
'@

$RS_MIGRATE = $RS_COMMON + "`n" + @'
d=$(data_dir)
safe_dir "$d" || { echo "data dir not usable"; exit 1; }
u=$(svc_user)
if [ -n "$u" ] && [ "$u" != root ] && [ "$(id -u)" = 0 ]; then
  su -s /bin/sh "$u" -c "INBOX_DATA_DIR='$d' node '$APP/server.mjs' inbox migrate" || exit 1
else
  INBOX_DATA_DIR="$d" node "$APP/server.mjs" inbox migrate || exit 1
fi
find "$d" -maxdepth 1 -type f -exec chmod 600 {} + 2>/dev/null
echo "@@migrated=1"
'@

$RS_ROLLBACK = $RS_COMMON + "`n" + @'
rc=0
systemctl stop "$SVC" || true
if [ -L "$APP/server.mjs" ]; then
  if [ "$PREVKIND" = link ]; then t="$PREVTARGET"; else t="$APP/releases/pre-symlink/server.mjs"; fi
  if [ -f "$t" ] && ln -sfn "$t" "$APP/server.mjs.rb" && mv -f "$APP/server.mjs.rb" "$APP/server.mjs"; then echo "@@prog_restored=1"; else echo "@@prog_restored=0"; rc=1; fi
else echo "@@prog_restored=unchanged"; fi
d=$(data_dir)
if safe_dir "$d"; then
  aside="$d/deploy-backups/rolled-back-orch-$STAMP"
  if [ "$DBBACKUP" != none ]; then
    if [ -f "$DBBACKUP" ]; then
      mkdir -p "$aside" && chmod 700 "$aside"
      for f in "$d/inbox.db" "$d/inbox.db-wal" "$d/inbox.db-shm"; do [ -e "$f" ] && mv -f "$f" "$aside/"; done
      if cp "$DBBACKUP" "$d/inbox.db" && chmod 600 "$d/inbox.db"; then echo "@@db_restored=1"; else echo "@@db_restored=0"; rc=1; fi
    else echo "@@db_restored=missing_backup"; rc=1; fi
  else
    if [ -e "$d/inbox.db" ]; then
      mkdir -p "$aside" && chmod 700 "$aside"
      for f in "$d/inbox.db" "$d/inbox.db-wal" "$d/inbox.db-shm"; do [ -e "$f" ] && mv -f "$f" "$aside/"; done
    fi
    echo "@@db_restored=removed_new"
  fi
fi
if [ -f "$APP/.env.pre-inbox" ] && cp -p "$APP/.env.pre-inbox" "$APP/.env"; then echo "@@env_restored=1"; else echo "@@env_restored=0"; rc=1; fi
# Drop the .env.pre-inbox copy when this run created it, so rollback leaves no stray file.
if [ "$PREEXISTED" = 0 ]; then rm -f "$APP/.env.pre-inbox" && echo "@@pre_removed=1"; fi
systemctl restart "$SVC" || rc=1
i=0; while [ "$i" -lt 20 ]; do [ "$(systemctl is-active "$SVC" 2>/dev/null)" = active ] && break; i=$((i+1)); sleep 1; done
exit $rc
'@

# ── broker .env lines: what is missing on the container, and which values would be added ──────
function Remove-Quotes([string]$v) {
    $v = ([string]$v).Trim()
    if ($v.Length -ge 2 -and (($v[0] -eq '"' -and $v[$v.Length - 1] -eq '"') -or ($v[0] -eq "'" -and $v[$v.Length - 1] -eq "'"))) { $v = $v.Substring(1, $v.Length - 2) }
    return $v.Trim()
}
# scheme://host[:port] of an absolute https URL; '' when it is not https.
function Get-HttpsOrigin([string]$Url) {
    $u = $null
    if (-not [uri]::TryCreate((Remove-Quotes $Url), [System.UriKind]::Absolute, [ref]$u)) { return '' }
    if ($u.Scheme -ne 'https' -or $u.UserInfo) { return '' }
    return $u.GetLeftPart([System.UriPartial]::Authority).TrimEnd('/')
}
# One origin or a comma list of https origins, normalised; '' when any part is not an https origin.
function Get-OriginsValue([string]$Raw) {
    $parts = @((Remove-Quotes $Raw).Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    if ($parts.Count -eq 0) { return '' }
    $out = @()
    foreach ($part in $parts) {
        $o = Get-HttpsOrigin $part
        if (-not $o -or $part.TrimEnd('/') -ne $o) { return '' }
        $out += $o
    }
    return ($out -join ',')
}

# ── helpers ───────────────────────────────────────────────────────────────────────────────────
function Get-LocalFreeMB {
    try {
        if ($env:OS -eq 'Windows_NT') { return [int]((Get-PSDrive -Name $root.Substring(0, 1)).Free / 1MB) }
        $r = Invoke-Native 'df' @('-Pk', $root)
        return [int]((($r.Lines | Select-Object -Last 1) -split '\s+')[3] / 1024)
    } catch { return -1 }
}
function Test-Port([string]$Name, $Value, [string]$Pattern) {
    if ([string]$Value -notmatch $Pattern) { Stop-Step 'preflight' "$Name has an unsupported value" }
}
function Get-Probe([int]$Tries = 6) {
    $last = $null
    for ($i = 0; $i -lt $Tries; $i++) {
        $r = Invoke-Remote 'probe' $RS_PROBE @{ WEBPORT = "$WebPort"; SVC = $ServiceName }
        if ($r.Code -eq 0 -and $r.Facts.ContainsKey('web_code')) { $last = $r.Facts; if ($r.Facts['web_code'] -eq '200' -and $r.Facts['svc_active'] -eq 'active') { return $last } }
        Start-Sleep -Seconds 2
    }
    return $last
}
function Get-RepoVersion { return (Get-Content -Raw -LiteralPath (Join-Path $root 'package.json') | ConvertFrom-Json).version }
function Invoke-Npm([string]$Label, [string[]]$NpmArgs) {
    Push-Location $root
    try { return (Invoke-Native 'npm' $NpmArgs) } finally { Pop-Location }
}

# ── rollback (best effort on every part, then verify the old version is back) ─────────────────
function Invoke-Rollback {
    $ok = $true
    Say '[rollback] restoring the previous state'
    if ($script:Touched.static -and $script:StaticBackupDir) {
        $a = @('-LxcHost', $LxcHost, '-LxcPath', $LxcPath, '-Path', $script:StaticBackupDir)
        if ($LxcUser) { $a += @('-LxcUser', $LxcUser) }
        $r = Invoke-Child 'restore.ps1' (Join-Path $root 'restore.ps1') $a
        if ($r.Code -ne 0) { $ok = $false; Say '[rollback] static site restore FAILED' } else { Say '[rollback] static site restored (restore.ps1)' }
    }
    elseif ($script:Touched.static) { $ok = $false; Say '[rollback] static site changed but no web root backup is known: restore it with restore.ps1 -List' }
    if ($script:Touched.broker -or $script:Touched.data) {
        $v = @{ APP = $RemoteDir; SVC = $ServiceName; STAMP = $script:Stamp; DBBACKUP = $script:DbBackup
                PREVKIND = $script:Facts['prog']; PREVTARGET = $script:Facts['prog_target']; PREEXISTED = $script:PreExisted }
        $r = Invoke-Remote 'rollback' $RS_ROLLBACK $v
        if ($r.Code -ne 0) { $ok = $false; Say '[rollback] broker/db/env restore FAILED' } else { Say '[rollback] broker program, database and env file restored; service restarted' }
    }
    elseif ($script:Touched.envcopy -or $script:Touched.env) {
        # Only .env / its .env.pre-inbox copy changed: undo those, no service restart.
        $r = Invoke-Remote 'envundo' $RS_ENVUNDO @{ APP = $RemoteDir; SVC = $ServiceName; PREEXISTED = $script:PreExisted }
        if ($r.Code -ne 0) { $ok = $false; Say '[rollback] .env restore FAILED' }
        else {
            $msg = '[rollback] .env restored from .env.pre-inbox'
            if ($r.Facts['pre_removed'] -eq '1') { $msg += '; the .env.pre-inbox copy this run created was removed' }
            Say $msg
        }
    }
    $p = Get-Probe 8
    if (-not $p) { $ok = $false; Say '[rollback] re-check: no answer' }
    else {
        $same = ($p['svc_active'] -eq $script:Old['svc_active']) -and ($p['web_code'] -eq $script:Old['web_code']) -and
                ($p['health_version'] -eq $script:Old['health_version']) -and ($p['chip'] -eq $script:Old['chip'])
        if ($same) { Say "[rollback] re-check OK: old version is serving again (service $($p['svc_active']), page $($p['web_code']))" }
        else { $ok = $false; Say '[rollback] re-check FAILED: the old state is not back' }
    }
    return $ok
}

# ── main ──────────────────────────────────────────────────────────────────────────────────────
$script:LogFile = Get-LogFile
Say ("deploy-inbox {0}{1}" -f $script:Stamp, $(if ($DryRun) { ' [DRY RUN: reads only, nothing is changed]' } else { '' }))
Say "log: $script:LogFile"
$final = $null
$exit = 1
try {
    # ---------------- 1. PREFLIGHT (nothing is touched) ----------------
    $script:Step = 'preflight'
    Say '[1/5] PREFLIGHT'
    if (-not $LxcHost) { Stop-Step 'preflight' 'LXC_HOST is not set (an ssh config Host name is fine)' }
    if (-not $LxcPath) { Stop-Step 'preflight' 'LXC_PATH is not set (static web root on the container)' }
    Test-Port 'LXC_HOST' $LxcHost '^[A-Za-z0-9][A-Za-z0-9._-]*$'
    Test-Port 'LXC_USER' $LxcUser '^([A-Za-z0-9][A-Za-z0-9._-]*)?$'
    Test-Port 'LXC_PATH' $LxcPath '^/[A-Za-z0-9._/-]+$'
    Test-Port 'BROKER_REMOTE_DIR' $RemoteDir '^/[A-Za-z0-9._/-]+$'
    Test-Port 'DEPLOY_REMOTE_BACKUP_DIR' $RemoteBackupDir '^/[A-Za-z0-9._/-]+$'
    Test-Port 'ServiceName' $ServiceName '^[A-Za-z0-9@._-]+$'
    Test-Port 'DEPLOY_PVE_HOST' $PveHost '^([A-Za-z0-9][A-Za-z0-9._-]*)?$'
    Test-Port 'DEPLOY_CTID' $Ctid '^[0-9]{0,9}$'
    Test-Port 'Branch' $Branch '^[A-Za-z0-9._/-]+$'
    if ($WebPort -lt 1 -or $WebPort -gt 65535) { Stop-Step 'preflight' 'WebPort out of range' }
    if ([bool]$PveHost -ne [bool]$Ctid) { Stop-Step 'preflight' 'set both DEPLOY_PVE_HOST and DEPLOY_CTID, or neither' }
    if ($SshKey -and -not (Test-Path -LiteralPath $SshKey -PathType Leaf)) { Stop-Step 'preflight' 'LXC_SSH_KEY does not point to a file' }
    if ($SshKey) { $env:LXC_SSH_KEY = $SshKey }   # child scripts pick it up; it is only ever passed to ssh -i
    Say "  target: ssh name from settings (not logged); key: $(if ($SshKey) { 'LXC_SSH_KEY (path not logged)' } else { 'ssh config / agent' })"

    # local: git
    $dirty = Invoke-Native 'git' @('-C', $root, 'status', '--porcelain')
    if ($dirty.Code -ne 0) { Stop-Step 'preflight' 'not a git checkout' }
    if (@($dirty.Lines | Where-Object { $_ }).Count -gt 0) { Stop-Step 'preflight' "the checkout has uncommitted changes" }
    $br = (Invoke-Native 'git' @('-C', $root, 'rev-parse', '--abbrev-ref', 'HEAD')).Lines | Select-Object -First 1
    $head = (Invoke-Native 'git' @('-C', $root, 'rev-parse', 'HEAD')).Lines | Select-Object -First 1
    if ($AllowLocal) {
        # Local QA branch: any branch name, HEAD may be ahead of origin/main, but must contain it.
        $ls = Invoke-Native 'git' @('-C', $root, 'ls-remote', 'origin', 'refs/heads/main')
        if ($ls.Code -ne 0 -or -not $ls.Lines) { Stop-Step 'preflight' 'cannot read origin (git ls-remote failed)' }
        $originMain = (($ls.Lines | Select-Object -First 1) -split '\s+')[0]
        $anc = Invoke-Native 'git' @('-C', $root, 'merge-base', '--is-ancestor', $originMain, $head)
        if ($anc.Code -ne 0) { Stop-Step 'preflight' 'this checkout does not contain the current origin/main (rebase the local branch onto it first)' }
        Say "  git: clean, on local branch '$br' (-AllowLocal), contains origin/main"
    }
    else {
        if ($br -ne $Branch) { Stop-Step 'preflight' "checkout is on '$br', expected '$Branch' (use -AllowLocal to run from a local branch)" }
        $ls = Invoke-Native 'git' @('-C', $root, 'ls-remote', 'origin', "refs/heads/$Branch")
        if ($ls.Code -ne 0 -or -not $ls.Lines) { Stop-Step 'preflight' 'cannot read origin (git ls-remote failed)' }
        if ((($ls.Lines | Select-Object -First 1) -split '\s+')[0] -ne $head) { Stop-Step 'preflight' "local $Branch is not the same commit as origin/$Branch (pull first, or use -AllowLocal for a local branch)" }
        Say "  git: clean, on $Branch, matches origin"
    }
    # local: disk
    $free = Get-LocalFreeMB
    if ($free -ge 0 -and $free -lt $MinLocalFreeMB) { Stop-Step 'preflight' "local free disk ${free} MB < $MinLocalFreeMB MB" }
    Say "  local disk: ok ($free MB free)"
    # local: build + tests
    $script:Expected = Get-RepoVersion
    if ($script:Expected -notmatch '^[0-9]+\.[0-9]+\.[0-9]+([.+-][0-9A-Za-z.+-]+)?$') { Stop-Step 'preflight' 'package.json version looks wrong' }
    if ($DryRun) { Say '  [DRY] would run: npm run check; npm run broker:bundle (skipped in a dry run)' }
    else {
        $r = Invoke-Npm 'check' @('run', 'check')
        foreach ($l in $r.Lines) { Write-Log "  [npm check] $l" }
        if ($r.Code -ne 0) { Stop-Step 'preflight' 'npm run check failed (typecheck, build or tests); see the log' }
        $r = Invoke-Npm 'bundle' @('run', 'broker:bundle')
        foreach ($l in $r.Lines) { Write-Log "  [npm bundle] $l" }
        if ($r.Code -ne 0) { Stop-Step 'preflight' 'npm run broker:bundle failed' }
        Say '  build and tests: ok'
    }
    $bundle = Join-Path $root 'dist-server/server.mjs'
    if (-not $DryRun) {
        if (-not (Test-Path -LiteralPath $bundle)) { Stop-Step 'preflight' 'dist-server/server.mjs is missing' }
        if (-not (Test-Path -LiteralPath (Join-Path $root 'dist/index.html'))) { Stop-Step 'preflight' 'dist/index.html is missing' }
        $bv = Invoke-Native 'node' @($bundle, 'inbox', 'version')
        if ($bv.Code -ne 0 -or (($bv.Lines | Select-Object -First 1) -ne "inbox v$($script:Expected)")) { Stop-Step 'preflight' 'the built bundle does not report the package version' }
    }
    # remote: ssh, node, env names, disk, current state
    $r = Invoke-Native 'ssh' ((Get-SshArgs) + @($script:Target, 'echo ssh-ok'))
    if ($r.Code -ne 0 -or -not ($r.Lines -contains 'ssh-ok')) { Stop-Step 'preflight' 'ssh login failed in BatchMode (key/agent/ssh config); nothing was touched' }
    Say '  ssh (BatchMode): ok'
    $fr = Invoke-Remote 'facts' $RS_FACTS @{ APP = $RemoteDir; WEBROOT = $LxcPath; SVC = $ServiceName; BKDIR = $RemoteBackupDir }
    if ($fr.Code -ne 0) { Stop-Step 'preflight' 'remote read-only checks did not run' }
    $script:Facts = $fr.Facts
    $script:PreExisted = $script:Facts['pre_existed']
    $nv = $script:Facts['node']
    if ($nv -notmatch '^v(\d+)\.(\d+)\.') { Stop-Step 'preflight' 'node is not installed on the container' }
    # The inbox uses node:sqlite, which needs Node >= 22.16 (server/inbox/sqlite.ts, package.json engines).
    if ([int]$Matches[1] -lt 22 -or ([int]$Matches[1] -eq 22 -and [int]$Matches[2] -lt 16)) { Stop-Step 'preflight' "node $nv on the container is older than 22.16" }
    Say "  remote node: $nv"
    if ($script:Facts['env_file'] -ne '1') { Stop-Step 'preflight' "no .env in $RemoteDir on the container" }
    $missing = @()
    if ($script:Facts['env_missing']) { $missing = @($script:Facts['env_missing'] -split '\s+' | Where-Object { $_ }) }
    $script:AddData = $missing -contains 'INBOX_DATA_DIR'
    $script:AddBind = $missing -contains 'BROKER_BIND'
    $script:AddOrigins = $missing -contains 'INBOX_ALLOWED_ORIGINS'
    if ($script:Facts['bind_state'] -eq 'other') { Stop-Step 'preflight' 'BROKER_BIND in the container .env is not 127.0.0.1; not changing an existing value, fix it by hand' }
    # INBOX_DATA_DIR value for a missing line: deploy.env key, else the default.
    $script:NewData = Remove-Quotes $InboxDataDir
    if (-not $script:NewData) { $script:NewData = '/var/lib/havenlab-inbox' }
    if ($script:AddData) {
        if ($script:NewData -notmatch '^/[A-Za-z0-9._/-]+$') { Stop-Step 'preflight' 'INBOX_DATA_DIR (deploy.env) must be an absolute plain path' }
        $wr = $LxcPath.TrimEnd('/')
        if ($script:NewData.TrimEnd('/') -eq $wr -or $script:NewData.StartsWith("$wr/")) { Stop-Step 'preflight' 'INBOX_DATA_DIR (deploy.env) must be outside the web root' }
    }
    elseif ($script:Facts['datadir_ok'] -ne '1') { Stop-Step 'preflight' 'INBOX_DATA_DIR in the container .env must be an absolute plain path outside the web root' }
    # INBOX_ALLOWED_ORIGINS value for a missing line: deploy.env key, else the origin of an https HAVEN_URL.
    $script:NewOrigins = ''
    $script:OriginsSource = ''
    if ($script:AddOrigins) {
        if (Remove-Quotes $InboxAllowedOrigins) {
            $script:NewOrigins = Get-OriginsValue $InboxAllowedOrigins
            $script:OriginsSource = 'deploy.env INBOX_ALLOWED_ORIGINS'
            if (-not $script:NewOrigins) { Stop-Step 'preflight' 'INBOX_ALLOWED_ORIGINS in deploy.env is not an https origin (expected https://<dashboard-host>)' }
        }
        else {
            $script:NewOrigins = Get-HttpsOrigin $HavenUrl
            $script:OriginsSource = 'origin of HAVEN_URL'
            if (-not $script:NewOrigins) { Stop-Step 'preflight' 'INBOX_ALLOWED_ORIGINS is missing in the container .env and no https origin is available: set INBOX_ALLOWED_ORIGINS in deploy.env, or set HAVEN_URL to an https URL' }
        }
    }
    $script:EnvAddLines = @()
    if ($script:AddData) { $script:EnvAddLines += "INBOX_DATA_DIR=$($script:NewData)" }
    if ($script:AddBind) { $script:EnvAddLines += 'BROKER_BIND=127.0.0.1' }
    if ($script:AddOrigins) { $script:EnvAddLines += "INBOX_ALLOWED_ORIGINS=$($script:NewOrigins)" }
    if ($script:EnvAddLines.Count -eq 0) { Say '  remote .env: INBOX_DATA_DIR, BROKER_BIND, INBOX_ALLOWED_ORIGINS all present; nothing to add' }
    else {
        Say "  remote .env: missing $($missing -join ', '); will add after the .env.pre-inbox backup:"
        foreach ($l in $script:EnvAddLines) { Say "    + $l" }
    }
    if ([int]$script:Facts['free_min_mb'] -lt $MinRemoteFreeMB) { Stop-Step 'preflight' "container free disk $($script:Facts['free_min_mb']) MB < $MinRemoteFreeMB MB" }
    Say "  remote disk: ok ($($script:Facts['free_min_mb']) MB free at the tightest spot)"
    if ($script:Facts['nginx'] -eq 'fail') { Stop-Step 'preflight' 'nginx -t fails on the container already; fix it first' }
    if ($script:Facts['web_writable'] -ne '1') { Stop-Step 'preflight' 'the web root is missing or not writable' }
    if ($script:Facts['prog'] -eq 'none') { Stop-Step 'preflight' "no server.mjs in $RemoteDir (this script updates an existing broker)" }
    if ($script:Facts['prog'] -eq 'link' -and $script:Facts['prog_target'] -notmatch '^/[A-Za-z0-9._/-]+$') { Stop-Step 'preflight' 'unexpected server.mjs link target' }
    Say "  nginx -t: $($script:Facts['nginx']) (no nginx change and no reload are needed)"
    $script:Old = Get-Probe 3
    if (-not $script:Old) { Stop-Step 'preflight' 'the dashboard on the container does not answer (port check)' }
    Say "  current: service $($script:Old['svc_active']), page $($script:Old['web_code']), broker $($script:Old['health_version']), site v$($script:Old['chip'])"
    if ($script:Old['svc_active'] -ne 'active') { Stop-Step 'preflight' 'the broker service is not active before the deploy' }

    if (-not $Force -and $script:EnvAddLines.Count -eq 0 -and $script:Old['health_version'] -eq $script:Expected -and $script:Old['chip'] -eq $script:Expected) {
        Say "already at $($script:Expected): nothing to do (use -Force to redeploy)"
        $final = "PASS inbox $($script:Expected)"; $exit = 0
        throw 'DONE'
    }
    $method = if ($PveHost) { 'pct' } else { 'tar' }
    if ($DryRun) {
        Say '[DRY] plan, nothing below is executed:'
        if ($script:EnvAddLines.Count -eq 0) { Say '[DRY] .env: no lines to add (INBOX_DATA_DIR, BROKER_BIND, INBOX_ALLOWED_ORIGINS all present)' }
        else {
            Say '[DRY] .env lines that would be added (after the .env.pre-inbox backup):'
            foreach ($l in $script:EnvAddLines) { Say "[DRY]   + $l" }
        }
        Say "[DRY] 2/5 BACKUP: $(if ($PveHost) { 'pct snapshot pre-inbox-<stamp> on the Proxmox host (falls back to a tar if it fails)' } else { 'tar of web root + broker folder (no .env) on the container' }); .env copied to .env.pre-inbox; inbox backup-raw of the database"
        Say '[DRY] 3/5 BROKER: create/secure the data folder (0700, files 0600); scripts/lxc/deploy-broker.ps1 (new release stamp, previous kept, DB backup, restart, health check, auto rollback); inbox migrate'
        Say '[DRY] 4/5 STATIC: deploy.ps1 (backs up the web root locally, then replaces dist/ files only)'
        Say "[DRY] 5/5 CHECKS: service active; port $WebPort page 200; /api/health = $($script:Expected); site chip = v$($script:Expected); /api/auth/state 200; /api/inbox answers"
        Say '[DRY] on any failure after the first change: restore.ps1, previous release, DB from backup, .env.pre-inbox, restart, re-check old version'
        $final = "PASS inbox $($script:Expected) (dry run: nothing was changed)"; $exit = 0
        throw 'DONE'
    }

    # ---------------- 2. BACKUP ----------------
    $script:Step = 'backup'
    Say '[2/5] BACKUP'
    $script:StageDir = "/tmp/havenlab-inbox-stage-$($script:Stamp)"
    $r = Invoke-Native 'ssh' ((Get-SshArgs) + @($script:Target, "mkdir -p $($script:StageDir)"))
    if ($r.Code -ne 0) { Stop-Step 'backup' 'cannot create the staging folder on the container' }
    $r = Invoke-Native 'scp' ((Get-SshArgs) + @($bundle, "$($script:Target):$($script:StageDir)/server.mjs"))
    if ($r.Code -ne 0) { Stop-Step 'backup' 'cannot copy the new bundle to the container' }
    $backupWhere = ''
    if ($method -eq 'pct') {
        $snap = "pre-inbox-$($script:Stamp)"
        $s = Invoke-Native 'ssh' ((Get-SshArgs) + @($PveHost, "pct snapshot $Ctid $snap"))
        $l = Invoke-Native 'ssh' ((Get-SshArgs) + @($PveHost, "pct listsnapshot $Ctid"))
        if ($s.Code -eq 0 -and $l.Code -eq 0 -and (($l.Lines -join "`n") -match [regex]::Escape($snap))) {
            $backupWhere = "Proxmox snapshot '$snap' (ct $Ctid); roll back with: pct rollback $Ctid $snap"
        } else {
            Say '  WARN: pct snapshot did not work; falling back to the tar backup'
            $method = 'tar'
        }
    }
    # .env.pre-inbox copy first, tracked, so any later failure can put .env back and drop a copy this run created.
    $r = Invoke-Remote 'envcopy' $RS_ENVCOPY @{ APP = $RemoteDir; SVC = $ServiceName }
    if ($r.Facts.ContainsKey('pre_existed')) { $script:PreExisted = $r.Facts['pre_existed'] }
    if ($r.Code -ne 0 -or $r.Facts['env_copy'] -ne '1') { Stop-Step 'backup' 'could not copy .env to .env.pre-inbox' }
    $script:Touched.envcopy = $true
    Say "  env file copied to $RemoteDir/.env.pre-inbox"
    if ($script:EnvAddLines.Count -gt 0) {
        $script:Touched.env = $true
        $v = @{ APP = $RemoteDir; SVC = $ServiceName
                ADD_DATA = $(if ($script:AddData) { '1' } else { '0' }); ADD_BIND = $(if ($script:AddBind) { '1' } else { '0' }); ADD_ORIGINS = $(if ($script:AddOrigins) { '1' } else { '0' })
                NEW_DATA = $script:NewData; NEW_ORIGINS = $script:NewOrigins }
        $r = Invoke-Remote 'envadd' $RS_ENVADD $v
        if ($r.Code -ne 0) { Stop-Step 'backup' 'could not add the missing .env lines' }
        Say "  .env lines added: $($r.Facts['env_added'])"
    }
    $r = Invoke-Remote 'backup' $RS_BACKUP @{ APP = $RemoteDir; WEBROOT = $LxcPath; SVC = $ServiceName; BKDIR = $RemoteBackupDir; STAMP = $script:Stamp; STAGE = $script:StageDir; METHOD = $method }
    if ($r.Code -ne 0) { Stop-Step 'backup' "remote backup failed ($((($r.Lines | Where-Object { $_ -notmatch '^@@' } | Select-Object -Last 1))))" }
    $script:DbBackup = $r.Facts['db_backup']
    if (-not $script:DbBackup -or ($script:DbBackup -ne 'none' -and $script:DbBackup -notmatch '^/[A-Za-z0-9._/-]+$')) { Stop-Step 'backup' 'database backup result not understood' }
    if ($method -eq 'tar') { $backupWhere = "tar $($r.Facts['tar']) on the container (web root + broker folder, no .env)" }
    Say "  method: $method"
    Say "  backup: $backupWhere"
    Say "  database: $(if ($script:DbBackup -eq 'none') { 'no inbox database yet' } else { "backup-raw copy $($script:DbBackup)" })"

    # ---------------- 3. BROKER ----------------
    $script:Step = 'broker'
    Say '[3/5] BROKER'
    $script:Touched.data = $true
    $r = Invoke-Remote 'data' $RS_DATA @{ APP = $RemoteDir; SVC = $ServiceName }
    if ($r.Code -ne 0) { Stop-Step 'broker' 'could not prepare the data folder' }
    Say "  data folder: $($r.Facts['data_dir']) (mode 0700, files 0600)"
    $script:Touched.broker = $true
    $a = @('-LxcHost', $LxcHost, '-RemoteDir', $RemoteDir, '-SkipBuild')
    if ($LxcUser) { $a += @('-LxcUser', $LxcUser) }
    if ($SshKey) { $a += @('-SshKey', $SshKey) }
    $r = Invoke-Child 'deploy-broker' (Join-Path $PSScriptRoot 'deploy-broker.ps1') $a
    $tail = ($r.Lines | Where-Object { $_ -match '^\[deploy\]' } | Select-Object -Last 1)
    if ($r.Code -ne 0) { Stop-Step 'broker' "deploy-broker failed: $tail" }
    Say "  $tail"
    $r = Invoke-Remote 'migrate' $RS_MIGRATE @{ APP = $RemoteDir; SVC = $ServiceName }
    if ($r.Code -ne 0) { Stop-Step 'broker' 'inbox migrate failed' }
    Say '  database migrated (inbox migrate), data files mode 0600'

    # ---------------- 4. STATIC ----------------
    $script:Step = 'static'
    Say '[4/5] STATIC SITE'
    $backups = Join-Path $root 'backups'
    $before = @(); if (Test-Path -LiteralPath $backups) { $before = @(Get-ChildItem -LiteralPath $backups -Directory -Filter 'lxc-*' | ForEach-Object { $_.Name }) }
    $script:Touched.static = $true
    $a = @('-LxcHost', $LxcHost, '-LxcPath', $LxcPath, '-SkipCheck')
    if ($LxcUser) { $a += @('-LxcUser', $LxcUser) }
    $r = Invoke-Child 'deploy.ps1' (Join-Path $root 'deploy.ps1') $a
    if (Test-Path -LiteralPath $backups) {
        $new = @(Get-ChildItem -LiteralPath $backups -Directory -Filter 'lxc-*' | Where-Object { $before -notcontains $_.Name } | Sort-Object Name)
        foreach ($n in $new) { if (Test-Path -LiteralPath (Join-Path $backups ($n.Name + '.meta.txt'))) { $script:StaticBackupDir = $n.FullName } }
    }
    if ($r.Code -ne 0) {
        if (-not $script:StaticBackupDir) { $script:Touched.static = $false }
        Stop-Step 'static' 'deploy.ps1 failed'
    }
    if (-not $script:StaticBackupDir) { Stop-Step 'static' 'deploy.ps1 finished but no web root backup was recorded' }
    Say "  dist/ deployed; web root backup: $(Split-Path -Leaf $script:StaticBackupDir) (local backups folder)"

    # ---------------- 5. CHECKS ----------------
    $script:Step = 'checks'
    Say '[5/5] CHECKS'
    $p = Get-Probe 8
    if (-not $p) { Stop-Step 'checks' 'the dashboard did not answer' }
    $bad = @()
    if ($p['svc_active'] -ne 'active') { $bad += "service is $($p['svc_active'])" }
    if ($p['web_code'] -ne '200') { $bad += "page returned $($p['web_code'])" }
    if ($p['root_marker'] -ne '1' -or $p['asset_ok'] -ne '1') { $bad += 'dashboard page or its script is missing' }
    if ($p['health_version'] -ne $script:Expected) { $bad += "/api/health version is $($p['health_version']), expected $($script:Expected)" }
    if ($p['chip'] -ne $script:Expected) { $bad += "version chip is v$($p['chip']), expected v$($script:Expected)" }
    if ($p['auth_code'] -ne '200') { $bad += "/api/auth/state returned $($p['auth_code'])" }
    if (@('200', '401', '403', '404') -notcontains $p['inbox_code']) { $bad += "/api/inbox answered $($p['inbox_code'])" }
    if ($bad.Count -gt 0) { Stop-Step 'checks' ($bad -join '; ') }
    Say "  service active; page 200; /api/health $($p['health_version']); chip v$($p['chip']); auth 200; inbox endpoint $($p['inbox_code'])"
    Say '  next (manual, not automated): run "inbox set-passcode" on the container, log in once; the inbox flag stays off until "inbox enable"'
    $final = "PASS inbox $($script:Expected)"; $exit = 0
}
catch {
    $m = $_.Exception.Message
    if ($m -ne 'DONE') {
        $step = $script:Step; $reason = $m
        if ($m -match '^STEP\|([a-z]+)\|(.*)$') { $step = $Matches[1]; $reason = $Matches[2] }
        else { $reason = "unexpected error: $m" }
        Write-Log "failure at ${step}: $reason"
        $any = $script:Touched.data -or $script:Touched.broker -or $script:Touched.static -or $script:Touched.envcopy -or $script:Touched.env
        $rolled = 'no'
        if ($any) {
            $okRb = $false
            try { $okRb = Invoke-Rollback } catch { Write-Log "rollback error: $($_.Exception.Message)" }
            if ($okRb) { $rolled = 'yes' }
        } else { Say '[rollback] nothing had been changed' }
        $final = "FAIL ${step}: $reason (rolled back: $rolled)"
        $exit = 1
    }
}
finally {
    if ($script:StageDir) { try { Invoke-Native 'ssh' ((Get-SshArgs) + @($script:Target, "rm -rf $($script:StageDir)")) | Out-Null } catch { } }
}
Write-Log "final: $final"
Write-Host $final
exit $exit
