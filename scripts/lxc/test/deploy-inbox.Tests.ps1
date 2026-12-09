# Pester tests for scripts/lxc/deploy-inbox.ps1 against a LOCAL FAKE TARGET only.
# The "container" is a temp folder: fake ssh/scp/systemctl/nginx/pct shims run its commands on this
# machine, a tiny node server stands in for nginx, and no network or real host is ever contacted.
# Needs: pwsh, git, node >= 22.16, sh, tar. Linux/macOS only (skipped on Windows).
#
#   pwsh -NoProfile -Command "Invoke-Pester scripts/lxc/test/deploy-inbox.Tests.ps1 -Output Detailed"
#
# Before running: npm run build && npm run broker:bundle   (the fixture reuses dist/ and dist-server/).

BeforeDiscovery {
    $script:CanRun = (-not $IsWindows) -and [bool](Get-Command sh -ErrorAction SilentlyContinue) -and [bool](Get-Command git -ErrorAction SilentlyContinue) -and [bool](Get-Command node -ErrorAction SilentlyContinue)
}

BeforeAll {
        function Remove-EnvLines($fx, [string[]]$Names) {
            $keep = Get-Content "$($fx.App)/.env" | Where-Object { $line = $_; -not ($Names | Where-Object { $line -match "^\s*$([regex]::Escape($_))\s*=" }) }
            Set-Content "$($fx.App)/.env" ($keep -join "`n")
        }
        function Count-EnvLine($fx, [string]$Name) {
            return @(Get-Content "$($fx.App)/.env" | Where-Object { $_ -match "^\s*$([regex]::Escape($Name))\s*=" }).Count
        }
    $script:Src = (Resolve-Path (Join-Path $PSScriptRoot '..\..\..')).Path
    $script:Shims = Join-Path $PSScriptRoot 'fake-target'
    foreach ($f in 'dist/index.html', 'dist-server/server.mjs') {
        if (-not (Test-Path (Join-Path $script:Src $f))) { throw "missing ${f}: run 'npm run build && npm run broker:bundle' first" }
    }
    $script:Version = (Get-Content -Raw (Join-Path $script:Src 'package.json') | ConvertFrom-Json).version
    $script:Saved = @{}
    $script:Procs = @()

    function Get-FreePort { (node -e 'const s=require("net").createServer().listen(0,"127.0.0.1",()=>{console.log(s.address().port);s.close()})') }

    function Set-TestEnv([hashtable]$h) {
        foreach ($k in $h.Keys) {
            if (-not $script:Saved.ContainsKey($k)) { $script:Saved[$k] = [Environment]::GetEnvironmentVariable($k) }
            [Environment]::SetEnvironmentVariable($k, $h[$k])
        }
    }

    function New-Fixture {
        $t = Join-Path ([IO.Path]::GetTempPath()) ("dinbox-" + [guid]::NewGuid().ToString('n').Substring(0, 8))
        $fx = [pscustomobject]@{
            T = $t; Repo = "$t/repo"; Origin = "$t/origin.git"; Fake = "$t/fake"
            Www = "$t/remote/www"; App = "$t/remote/app"; Data = "$t/remote/data"; Bk = "$t/remote/bk"; Logs = "$t/logs"
            Key = "$t/key-file"; Web = (Get-FreePort); Broker = (Get-FreePort); Canary = 'canary-' + [guid]::NewGuid().ToString('n').Substring(0, 12)
        }
        foreach ($d in $fx.Repo, $fx.Fake, $fx.Www, "$($fx.Www)/assets", $fx.App, $fx.Data, $fx.Bk, $fx.Logs, "$($fx.Repo)/scripts/lxc") { New-Item -ItemType Directory -Force -Path $d | Out-Null }
        # repo fixture: the real deploy scripts + prebuilt artifacts, a trivial npm "check", a local bare origin
        foreach ($f in 'deploy.ps1', 'restore.ps1', 'RemoteSync.ps1', 'scripts/lxc/deploy-inbox.ps1', 'scripts/lxc/deploy-broker.ps1', 'scripts/lxc/deploy-broker.sh') {
            Copy-Item (Join-Path $script:Src $f) (Join-Path $fx.Repo $f)
        }
        Copy-Item (Join-Path $script:Src 'dist') "$($fx.Repo)/dist" -Recurse
        New-Item -ItemType Directory "$($fx.Repo)/dist-server" | Out-Null
        Copy-Item (Join-Path $script:Src 'dist-server/server.mjs') "$($fx.Repo)/dist-server/server.mjs"
        $pkg = '{"name":"fx","version":"' + $script:Version + '","scripts":{"check":"node -e \"process.exit(process.env.FX_FAIL_CHECK?1:0)\"","broker:bundle":"node -e 0"}}'
        Set-Content "$($fx.Repo)/package.json" $pkg
        Set-Content "$($fx.Repo)/.gitignore" "dist`ndist-server`nbackups`ndeploy.env`nnode_modules"
        git init -q -b main $fx.Repo; git init -q --bare $fx.Origin
        git -C $fx.Repo config user.email t@example.invalid; git -C $fx.Repo config user.name t
        git -C $fx.Repo add -A; git -C $fx.Repo commit -q -m fixture
        git -C $fx.Repo remote add origin $fx.Origin; git -C $fx.Repo push -q origin main 2>$null
        # fake container: previous release (0.1.0), its dashboard, a config the deploy must keep, a seeded DB
        Copy-Item "$script:Shims/old-server.mjs" "$($fx.App)/server.mjs"
        Set-Content "$($fx.App)/.env" ("PORT=$($fx.Broker)`nBROKER_BIND=127.0.0.1`nINBOX_DATA_DIR=$($fx.Data)`nINBOX_ALLOWED_ORIGINS=https://$($fx.Canary).example`nSECRET_CANARY=$($fx.Canary)`n")
        Set-Content "$($fx.Www)/index.html" '<html><body><div id="root"></div><script type="module" src="/assets/index-old.js"></script></body></html>'
        Set-Content "$($fx.Www)/assets/index-old.js" 'title="Haven Lab dashboard v0.1.0"'
        Set-Content "$($fx.Www)/config.json" '{"keep":"me"}'
        Set-Content $fx.Key "KEYFILE-$($fx.Canary)"
        Set-TestEnv @{
            PATH = "$script:Shims$([IO.Path]::PathSeparator)$($script:Saved['PATH'] ?? $env:PATH)"; FAKE_DIR = $fx.Fake; FAKE_APP = $fx.App; FAKE_WWW = $fx.Www
            BROKER_PORT = "$($fx.Broker)"; FRONT_PORT = "$($fx.Web)"; HAVEN_SYNC_BACKEND = 'ssh-tar'; HEALTH_TRIES = '6'
            LXC_USER = $null; LXC_HOST = $null; LXC_PATH = $null; LXC_SSH_KEY = $null; DEPLOY_PVE_HOST = $null; DEPLOY_CTID = $null
            INBOX_ALLOWED_ORIGINS = $null; INBOX_DATA_DIR = $null; HAVEN_URL = $null
            FAKE_SSH_DOWN = $null; FAKE_FAIL_ROLLBACK = $null; FAKE_FAIL_EXTRACT = $null; FAKE_NGINX_BAD = $null; FAKE_PCT_FAIL = $null; FX_FAIL_CHECK = $null
        }
        $env:INBOX_DATA_DIR = $fx.Data
        $null = node "$($fx.App)/../../repo/dist-server/server.mjs" inbox register-agent planbot
        $env:INBOX_DATA_DIR = $null
        $script:Procs += Start-Process node -ArgumentList "$script:Shims/front.mjs" -PassThru -RedirectStandardOutput "$($fx.T)/front.out" -RedirectStandardError "$($fx.T)/front.err"
        & "$script:Shims/systemctl" restart havenlab-broker
        for ($i = 0; $i -lt 30; $i++) { try { if ((Invoke-WebRequest "http://127.0.0.1:$($fx.Web)/api/health" -UseBasicParsing).StatusCode -eq 200) { break } } catch { Start-Sleep -Milliseconds 200 } }
        Set-Content "$($fx.Fake)/calls.log" ''
        return $fx
    }

    function Remove-Fixture($fx) {
        & "$script:Shims/systemctl" stop havenlab-broker
        foreach ($p in $script:Procs) { try { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } catch { } }
        $script:Procs = @()
        foreach ($k in @($script:Saved.Keys)) { [Environment]::SetEnvironmentVariable($k, $script:Saved[$k]) }
        $script:Saved = @{}
        Remove-Item -Recurse -Force $fx.T -ErrorAction SilentlyContinue
    }

    # Everything on the fake container that a deploy could change, as one string.
    function Get-State($fx) {
        $files = Get-ChildItem "$($fx.T)/remote" -Recurse -File | Where-Object { $_.FullName -notmatch '/(deploy-backups|bk)/' } | Sort-Object FullName |
            ForEach-Object { '{0} {1}' -f $_.FullName.Substring($fx.T.Length), (Get-FileHash $_.FullName).Hash }
        $link = (Get-Item "$($fx.App)/server.mjs").LinkTarget
        return (($files -join "`n") + "`nlink=$link")
    }

    function Invoke-Deploy($fx, [string[]]$More = @()) {
        $a = @('-LxcHost', 'fake-lxc', '-LxcPath', $fx.Www, '-RemoteDir', $fx.App, '-RemoteBackupDir', $fx.Bk, '-LogDir', $fx.Logs, '-WebPort', $fx.Web, '-SshKey', $fx.Key)
        $out = & pwsh -NoProfile -File "$($fx.Repo)/scripts/lxc/deploy-inbox.ps1" @a @More 2>&1 | ForEach-Object { "$_" }
        $log = Get-ChildItem $fx.Logs -Filter 'homelab-inbox-deploy-*.log' | Sort-Object LastWriteTime | Select-Object -Last 1
        $code = $LASTEXITCODE
        if ($env:DINBOX_SHOW) { $out | ForEach-Object { Write-Host "| $_" } }
        if ($env:DINBOX_DEBUG) { Get-ChildItem $fx.Logs -Filter 'homelab-inbox-deploy-*.log' | ForEach-Object { Write-Host (Get-Content -Raw $_.FullName) } }
        return [pscustomobject]@{
            Code = $code; Lines = @($out); Text = ($out -join "`n")
            Last = (@($out | Where-Object { $_.Trim() }) | Select-Object -Last 1)
            Log = $(if ($log) { Get-Content -Raw $log.FullName } else { '' }); LogFile = $log
        }
    }

    function Set-WrongChip($fx) {
        foreach ($f in Get-ChildItem "$($fx.Repo)/dist/assets" -Filter '*.js') {
            [IO.File]::WriteAllText($f.FullName, ([IO.File]::ReadAllText($f.FullName) -replace "dashboard v$([regex]::Escape($script:Version))", 'dashboard v0.0.9'))
        }
    }
    function Get-Serving($fx) {
        $h = (Invoke-RestMethod "http://127.0.0.1:$($fx.Web)/api/health").version
        $idx = (Invoke-WebRequest "http://127.0.0.1:$($fx.Web)/" -UseBasicParsing).Content
        $js = [regex]::Match($idx, 'src="(/assets/[^"]+\.js)"').Groups[1].Value
        $chip = [regex]::Match((Invoke-WebRequest "http://127.0.0.1:$($fx.Web)$js" -UseBasicParsing).Content, 'Haven Lab dashboard v([0-9A-Za-z.+-]+)').Groups[1].Value
        return "$h|$chip"
    }
    function Get-AgentCount($fx) {
        $env:INBOX_DATA_DIR = $fx.Data
        $j = node "$($fx.Repo)/dist-server/server.mjs" inbox status | ConvertFrom-Json
        $env:INBOX_DATA_DIR = $null
        return $j.counts.agents
    }
    function Assert-NoSecrets($fx, $r) {
        $r.Text | Should -Not -Match $fx.Canary
        $r.Log | Should -Not -Match $fx.Canary
        $r.Text | Should -Not -Match 'KEYFILE'
        $r.Log | Should -Not -Match 'KEYFILE'
    }
}

Describe 'deploy-inbox.ps1 against the local fake target' -Skip:(-not $script:CanRun) {
    BeforeEach { $script:fx = New-Fixture; $script:before = Get-State $script:fx }
    AfterEach { Remove-Fixture $script:fx }

    Context 'pass path' {
        It 'deploys broker + site, passes every check, prints exactly one PASS line' {
            $r = Invoke-Deploy $fx
            $r.Last | Should -Be "PASS inbox $script:Version"
            $r.Code | Should -Be 0
            ($r.Lines | Where-Object { $_ -match '^(PASS|FAIL) ' }).Count | Should -Be 1
            Get-Serving $fx | Should -Be "$script:Version|$script:Version"
            (Get-Item "$($fx.App)/server.mjs").LinkTarget | Should -Match '/releases/'
            Test-Path "$($fx.App)/.env.pre-inbox" | Should -BeTrue
            Test-Path "$($fx.Www)/config.json" | Should -BeTrue       # existing dashboard content survives
            (Get-Content -Raw "$($fx.App)/.env") | Should -Match 'SECRET_CANARY'  # .env itself untouched
            Get-ChildItem $fx.Bk -Filter 'tree-*.tgz' | Should -Not -BeNullOrEmpty  # tar backup (no Proxmox configured)
            (& tar -tzf (Get-ChildItem $fx.Bk -Filter 'tree-*.tgz')[0].FullName) -join "`n" | Should -Not -Match '(^|/)\.env'
            Get-ChildItem $fx.Bk -Filter 'inbox-*.db' | Should -Not -BeNullOrEmpty
            [int](Get-Item "$($fx.Data)/inbox.db").UnixFileMode | Should -Be 384   # 0600
            Assert-NoSecrets $fx $r
            $r.LogFile.FullName | Should -Match 'homelab-inbox-deploy-\d{8}-\d{6}\.log$'
        }
        It 'second run on the same version is a no-op PASS; -Force is a clean redeploy' {
            (Invoke-Deploy $fx).Last | Should -Be "PASS inbox $script:Version"
            $state = Get-State $fx
            $calls = (Get-Content "$($fx.Fake)/calls.log").Count
            $r2 = Invoke-Deploy $fx
            $r2.Last | Should -Be "PASS inbox $script:Version"
            $r2.Text | Should -Match 'nothing to do'
            Get-State $fx | Should -Be $state
            (Get-Content "$($fx.Fake)/calls.log" | Select-Object -Skip $calls) -join "`n" | Should -Not -Match 'scp '
            Start-Sleep -Seconds 1
            $r3 = Invoke-Deploy $fx @('-Force')
            $r3.Last | Should -Be "PASS inbox $script:Version"
            Get-Serving $fx | Should -Be "$script:Version|$script:Version"
        }
        It 'uses a Proxmox snapshot when a host and container id are configured' {
            $r = Invoke-Deploy $fx @('-PveHost', 'fake-pve', '-Ctid', '900')
            $r.Last | Should -Be "PASS inbox $script:Version"
            (Get-Content "$($fx.Fake)/snaps") -join ' ' | Should -Match 'pre-inbox-\d{14}'
            Get-ChildItem $fx.Bk -Filter 'tree-*.tgz' | Should -BeNullOrEmpty
            Get-ChildItem $fx.Bk -Filter 'inbox-*.db' | Should -Not -BeNullOrEmpty   # raw DB copy is still taken
        }
        It 'falls back to the tar backup when the snapshot fails' {
            $env:FAKE_PCT_FAIL = '1'
            $r = Invoke-Deploy $fx @('-PveHost', 'fake-pve', '-Ctid', '900')
            $r.Last | Should -Be "PASS inbox $script:Version"
            $r.Text | Should -Match 'falling back to the tar'
            Get-ChildItem $fx.Bk -Filter 'tree-*.tgz' | Should -Not -BeNullOrEmpty
        }
    }

    Context '-DryRun' {
        It 'prints every step and changes nothing' {
            $r = Invoke-Deploy $fx @('-DryRun')
            $r.Code | Should -Be 0
            $r.Last | Should -Match "^PASS inbox $([regex]::Escape($script:Version)) \(dry run"
            foreach ($s in '1/5', '2/5 BACKUP', '3/5 BROKER', '4/5 STATIC', '5/5 CHECKS') { $r.Text | Should -Match ([regex]::Escape($s)) }
            Get-State $fx | Should -Be $before
            Get-Serving $fx | Should -Be '0.1.0|0.1.0'
            $c = (Get-Content -Raw "$($fx.Fake)/calls.log")
            $c | Should -Not -Match 'scp '
            $c | Should -Not -Match 'pct snapshot'
            Test-Path "$($fx.App)/.env.pre-inbox" | Should -BeFalse
            Assert-NoSecrets $fx $r
        }
    }

    Context 'forced failures: preflight (nothing may change)' {
        It 'dirty checkout' {
            Add-Content "$($fx.Repo)/package.json" ' '
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: .*uncommitted.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'main is behind/ahead of origin' {
            Set-Content "$($fx.Repo)/x.txt" 'x'; git -C $fx.Repo add -A; git -C $fx.Repo commit -q -m local
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: .*origin.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'build/tests fail' {
            $env:FX_FAIL_CHECK = '1'
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: npm run check failed.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'a required .env name is missing (value never printed)' {
            (Get-Content "$($fx.App)/.env") | Where-Object { $_ -notmatch '^INBOX_ALLOWED_ORIGINS' } | Set-Content "$($fx.App)/.env"
            $b = Get-State $fx
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: INBOX_ALLOWED_ORIGINS is missing in the container \.env and no https origin is available.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $b
            Assert-NoSecrets $fx $r
        }
        It 'not enough free disk on the container' {
            $r = Invoke-Deploy $fx @('-MinRemoteFreeMB', '999999999')
            $r.Last | Should -Match '^FAIL preflight: container free disk .* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'ssh is unreachable' {
            $env:FAKE_SSH_DOWN = '1'
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: ssh login failed .* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'nginx -t already fails' {
            $env:FAKE_NGINX_BAD = '1'
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: nginx -t fails .* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
    }

    Context '-AllowLocal (local, not-yet-pushed QA branch)' {
        It 'without -AllowLocal a local branch ahead of origin/main is refused' {
            git -C $fx.Repo switch -q -c local-qa; Set-Content "$($fx.Repo)/local.txt" 'x'; git -C $fx.Repo add -A; git -C $fx.Repo commit -q -m local
            $r = Invoke-Deploy $fx @('-DryRun')
            $r.Last | Should -Match '^FAIL preflight: .*expected .main.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'with -AllowLocal the dry run passes from that local branch and changes nothing' {
            git -C $fx.Repo switch -q -c local-qa; Set-Content "$($fx.Repo)/local.txt" 'x'; git -C $fx.Repo add -A; git -C $fx.Repo commit -q -m local
            $r = Invoke-Deploy $fx @('-DryRun', '-AllowLocal')
            $r.Code | Should -Be 0
            $r.Last | Should -Match "^PASS inbox $([regex]::Escape($script:Version)) \(dry run"
            $r.Text | Should -Match '-AllowLocal'
            Get-State $fx | Should -Be $before
        }
        It 'with -AllowLocal a dirty checkout is still refused' {
            git -C $fx.Repo switch -q -c local-qa
            Add-Content "$($fx.Repo)/package.json" ' '
            $r = Invoke-Deploy $fx @('-DryRun', '-AllowLocal')
            $r.Last | Should -Match '^FAIL preflight: .*uncommitted.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
        It 'with -AllowLocal a branch that does not contain the current origin/main is refused' {
            git -C $fx.Repo switch -q -c local-qa
            Set-Content "$($fx.Repo)/newer.txt" 'n'; git -C $fx.Repo add -A; git -C $fx.Repo commit -q -m newer-main
            git -C $fx.Repo push -q origin HEAD:main 2>$null   # origin/main moves ahead of the "older" branch
            git -C $fx.Repo switch -q -c older HEAD~1
            $r = Invoke-Deploy $fx @('-DryRun', '-AllowLocal')
            $r.Last | Should -Match '^FAIL preflight: .*does not contain the current origin/main.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $before
        }
    }

    Context 'broker .env lines' {

        It 'lines missing: adds all three once, after the .env.pre-inbox backup, and passes' {
            (Get-Content "$($fx.App)/.env") | Where-Object { $_ -notmatch "^(INBOX_DATA_DIR|BROKER_BIND|INBOX_ALLOWED_ORIGINS)=" } | Set-Content "$($fx.App)/.env"
            $envBefore = Get-Content -Raw "$($fx.App)/.env"
            $r = Invoke-Deploy $fx @('-InboxAllowedOrigins', 'https://dash.example', '-InboxDataDir', $fx.Data)
            $r.Last | Should -Be "PASS inbox $script:Version"
            foreach ($n in 'INBOX_DATA_DIR', 'BROKER_BIND', 'INBOX_ALLOWED_ORIGINS') { Count-EnvLine $fx $n | Should -Be 1 }
            $env = Get-Content -Raw "$($fx.App)/.env"
            $env | Should -Match '(?m)^BROKER_BIND=127\.0\.0\.1$'
            $env | Should -Match '(?m)^INBOX_ALLOWED_ORIGINS=https://dash\.example$'
            $env.StartsWith($envBefore.TrimEnd("`n")) | Should -BeTrue
            (Get-Content -Raw "$($fx.App)/.env.pre-inbox").TrimEnd("`n") | Should -Be $envBefore.TrimEnd("`n")
            Assert-NoSecrets $fx $r
        }
        It 'lines missing: uses the origin of an https HAVEN_URL and the default data dir' {
            (Get-Content "$($fx.App)/.env") | Where-Object { $_ -notmatch "^(INBOX_DATA_DIR|INBOX_ALLOWED_ORIGINS)=" } | Set-Content "$($fx.App)/.env"
            $r = Invoke-Deploy $fx @('-DryRun', '-HavenUrl', 'https://dash.example/some/path')
            $r.Last | Should -Match 'dry run'
            $r.Text | Should -Match '\+ INBOX_ALLOWED_ORIGINS=https://dash\.example(?=\s|$)'
            $r.Text | Should -Match '\+ INBOX_DATA_DIR=/var/lib/havenlab-inbox'
            $r.Text | Should -Not -Match '\+ BROKER_BIND'
        }
        It 'all present: adds nothing and leaves .env byte-identical' {
            $envBefore = Get-Content -Raw "$($fx.App)/.env"
            $r = Invoke-Deploy $fx @('-InboxAllowedOrigins', 'https://other.example')
            $r.Last | Should -Be "PASS inbox $script:Version"
            $r.Text | Should -Match 'all present; nothing to add'
            Get-Content -Raw "$($fx.App)/.env" | Should -Be $envBefore
        }
        It 'wrong BIND: stops in preflight and changes nothing' {
            (Get-Content "$($fx.App)/.env") -replace '^BROKER_BIND=.*$', 'BROKER_BIND=0.0.0.0' | Set-Content "$($fx.App)/.env"
            $b = Get-State $fx
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL preflight: BROKER_BIND in the container \.env is not 127\.0\.0\.1.* \(rolled back: no\)$'
            $r.Text | Should -Not -Match '0\.0\.0\.0'
            Get-State $fx | Should -Be $b
        }
        It 'no https origin: stops in preflight when the origins line is missing and HAVEN_URL is not https' {
            (Get-Content "$($fx.App)/.env") | Where-Object { $_ -notmatch "^(INBOX_ALLOWED_ORIGINS)=" } | Set-Content "$($fx.App)/.env"
            $b = Get-State $fx
            $r = Invoke-Deploy $fx @('-HavenUrl', 'http://dash.example')
            $r.Last | Should -Match '^FAIL preflight: INBOX_ALLOWED_ORIGINS is missing in the container \.env and no https origin is available.* \(rolled back: no\)$'
            Get-State $fx | Should -Be $b
        }
        It 'dry run with missing lines prints exactly the lines that would be added and writes nothing' {
            (Get-Content "$($fx.App)/.env") | Where-Object { $_ -notmatch "^(INBOX_DATA_DIR|BROKER_BIND|INBOX_ALLOWED_ORIGINS)=" } | Set-Content "$($fx.App)/.env"
            $b = Get-State $fx
            $r = Invoke-Deploy $fx @('-DryRun', '-InboxAllowedOrigins', 'https://dash.example', '-InboxDataDir', $fx.Data)
            $r.Code | Should -Be 0
            $r.Last | Should -Match 'dry run'
            $r.Text | Should -Match '\+ INBOX_DATA_DIR='
            $r.Text | Should -Match '\+ BROKER_BIND=127\.0\.0\.1'
            $r.Text | Should -Match '\+ INBOX_ALLOWED_ORIGINS=https://dash\.example'
            Get-State $fx | Should -Be $b
            Test-Path "$($fx.App)/.env.pre-inbox" | Should -BeFalse
        }
        It 'backup fails after the .env edit: .env is put back and the new .env.pre-inbox copy is removed' {
            (Get-Content "$($fx.App)/.env") | Where-Object { $_ -notmatch "^(INBOX_ALLOWED_ORIGINS)=" } | Set-Content "$($fx.App)/.env"
            $envBefore = Get-Content -Raw "$($fx.App)/.env"
            $bad = "$($fx.Repo)/dist-server/server.mjs"
            [IO.File]::WriteAllText($bad, 'if (process.argv[3] === "backup-raw") { console.error("boom"); process.exit(1); }' + "`n" + [IO.File]::ReadAllText($bad))
            $r = Invoke-Deploy $fx @('-InboxAllowedOrigins', 'https://dash.example')
            $r.Last | Should -Match '^FAIL backup: remote backup failed.* \(rolled back: yes\)$'
            Get-Content -Raw "$($fx.App)/.env" | Should -Be $envBefore
            Test-Path "$($fx.App)/.env.pre-inbox" | Should -BeFalse
            Get-Content -Raw "$($fx.Fake)/calls.log" | Should -Not -Match 'systemctl (stop|restart)'
        }
    }

    Context 'forced failures after the first change (must roll back and re-check)' {
        It 'backup stage fails (database backup cannot be taken): live program, DB, env and site untouched; the new .env.pre-inbox copy is undone' {
            $bad = "$($fx.Repo)/dist-server/server.mjs"
            [IO.File]::WriteAllText($bad, 'if (process.argv[3] === "backup-raw") { console.error("boom"); process.exit(1); }' + "`n" + [IO.File]::ReadAllText($bad))
            $envBefore = Get-Content -Raw "$($fx.App)/.env"
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL backup: remote backup failed.* \(rolled back: yes\)$'
            Test-Path "$($fx.App)/.env.pre-inbox" | Should -BeFalse
            Get-Serving $fx | Should -Be '0.1.0|0.1.0'
            Get-Content -Raw "$($fx.App)/.env" | Should -Be $envBefore
            (Get-Item "$($fx.App)/server.mjs").LinkTarget | Should -BeNullOrEmpty
            Test-Path "$($fx.App)/releases" | Should -BeFalse
            Get-Content -Raw "$($fx.Fake)/calls.log" | Should -Not -Match 'systemctl (stop|restart)'
            Assert-NoSecrets $fx $r
        }
        It 'broker stage fails (new release dies at start and changed the schema)' {
            $bad = "$($fx.Repo)/dist-server/server.mjs"
            $orig = Get-Content -Raw $bad
            $inj = 'if (process.argv[2] !== "inbox") { const { DatabaseSync } = await import("node:sqlite"); const d = new DatabaseSync(process.env.INBOX_DATA_DIR + "/inbox.db"); d.exec("CREATE TABLE zz_v2 (x)"); d.close(); process.exit(1); }' + "`n"
            [IO.File]::WriteAllText($bad, $inj + $orig)
            $agents = Get-AgentCount $fx
            $envBefore = Get-Content -Raw "$($fx.App)/.env"
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL broker: .* \(rolled back: yes\)$'
            Get-Serving $fx | Should -Be '0.1.0|0.1.0'
            Get-Content -Raw "$($fx.App)/.env" | Should -Be $envBefore
            $env:INBOX_DATA_DIR = $fx.Data
            $t = node -e 'const m=require("node:sqlite");const d=new m.DatabaseSync(process.argv[1],{readOnly:true});console.log(d.prepare("SELECT count(*) c FROM sqlite_master WHERE name=?").get("zz_v2").c)' "$($fx.Data)/inbox.db"
            $env:INBOX_DATA_DIR = $null
            "$t" | Should -Be '0'
            "$(Get-AgentCount $fx)" | Should -Be "$agents"
            (& "$script:Shims/systemctl" is-active havenlab-broker) | Should -Be 'active'
            Assert-NoSecrets $fx $r
        }
        It 'broker stage fails because systemctl restart itself fails' {
            Set-Content "$($fx.Fake)/fail-restart-once" 'x'
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL broker: .* \(rolled back: yes\)$'
            Get-Serving $fx | Should -Be '0.1.0|0.1.0'
        }
        It 'static stage fails part-way: broker, DB, env and site all go back' {
            $env:FAKE_FAIL_EXTRACT = '1'
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL static: .* \(rolled back: yes\)$'
            Get-Serving $fx | Should -Be '0.1.0|0.1.0'
            Test-Path "$($fx.Www)/config.json" | Should -BeTrue
            (Get-Content -Raw "$($fx.Www)/assets/index-old.js") | Should -Match 'v0\.1\.0'
            (Get-Item "$($fx.App)/server.mjs").LinkTarget | Should -Match 'pre-symlink'
            (Get-Content -Raw "$($fx.App)/.env") | Should -Match 'SECRET_CANARY'
            $r.Text | Should -Match 're-check OK'
            Assert-NoSecrets $fx $r
        }
        It 'checks fail (site reports the wrong version): everything goes back' {
            Set-WrongChip $fx
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL checks: version chip is v0\.0\.9.* \(rolled back: yes\)$'
            Get-Serving $fx | Should -Be '0.1.0|0.1.0'
            (Get-Item "$($fx.App)/server.mjs").LinkTarget | Should -Match 'pre-symlink'
        }
        It 'reports rolled back: no when the rollback itself cannot run' {
            Set-WrongChip $fx
            $env:FAKE_FAIL_ROLLBACK = '1'
            $r = Invoke-Deploy $fx
            $r.Last | Should -Match '^FAIL checks: .* \(rolled back: no\)$'
        }
    }
}

Describe 'deploy-inbox.ps1 static critic rules' {
    BeforeAll {
        $script:Text = Get-Content -Raw (Join-Path $PSScriptRoot '..\deploy-inbox.ps1')
        $script:Lines = $script:Text -split "`n"
    }
    It 'never reads, copies or prints the ssh key (only Test-Path, -i, redaction)' {
        $uses = $script:Lines | Where-Object { $_ -match '\$SshKey|LXC_SSH_KEY' -and $_ -notmatch '^\s*#' }
        foreach ($l in $uses) { $l | Should -Not -Match 'Get-Content|ReadAll|Copy-Item|Set-Content|Out-File' -Because $l.Trim() }
        foreach ($l in $uses) {
            $x = $l -replace '\$\(if \(\$SshKey\)', ''   # the allowed "key set?" yes/no in the target line
            if ($x -match '^\s*(Say|Write-Host|Write-Log)\b') { $x | Should -Not -Match '\$SshKey' -Because $l.Trim() }
        }
    }
    It 'has no hardcoded address other than loopback, and no private host or container ids' {
        $ips = [regex]::Matches($script:Text, '\b(\d{1,3}\.){3}\d{1,3}\b') | ForEach-Object { $_.Value } | Where-Object { $_ -ne '127.0.0.1' }
        @($ips).Count | Should -Be 0
        $script:Text | Should -Not -Match '(?i)\.lan\b|\.local\b|\.internal\b'
    }
    It 'has a rollback that covers static, broker, database and env, and reports it in the final line' {
        $script:Text | Should -Match 'function Invoke-Rollback'
        foreach ($k in 'restore\.ps1', 'prog_restored', 'db_restored', 'env_restored', 'rolled back: ') { $script:Text | Should -Match $k }
    }
    It 'only prints the .env variable names, never lines from it' {
        $script:Text | Should -Not -Match '(?m)^\s*(cat|type|Get-Content)\b.*\.env\b'
        $script:Text | Should -Not -Match 'grep(?! -Eq| -q)[^\n]*\$envf'
    }
    It 'stays PowerShell 5.1 compatible (no ?. ?? ternary, && or ||, -AsHashtable)' {
        $code = [regex]::Replace($script:Text, "(?s)@'.*?\n'@", '')
        $code = $code -replace '\$f && sh \$f', ''   # that && is inside the quoted remote (sh) command
        $code | Should -Not -Match '\?\?|\?\.|\s\?\s.+\s:\s|&&|\|\||-AsHashtable'
    }
}
