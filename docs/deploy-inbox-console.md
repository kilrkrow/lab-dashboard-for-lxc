# Inbox S1 + S2: deploy

## One command (use this first)

From a clean checkout of `main` that matches `origin/main`, in Windows PowerShell:

```powershell
$env:LXC_HOST = '<ssh-config-host-name>'   # or a plain address plus $env:LXC_USER
$env:LXC_PATH = '<static-web-root>'
# optional: $env:LXC_SSH_KEY (key file path, only passed to ssh -i), $env:BROKER_REMOTE_DIR
# optional Proxmox snapshot: $env:DEPLOY_PVE_HOST = '<ssh-name-of-proxmox-host>'; $env:DEPLOY_CTID = '<CTID>'
.\scripts\lxc\deploy-inbox.ps1 -DryRun   # reads only, prints every step
.\scripts\lxc\deploy-inbox.ps1           # the deploy
```

To run it from a local branch that is not pushed yet (local QA), add `-AllowLocal`. The checkout
must still be clean and must contain the current `origin/main`.

Any of the broker `.env` lines `INBOX_DATA_DIR`, `BROKER_BIND` and `INBOX_ALLOWED_ORIGINS` that are
missing on the container are added by the script, after it copies `.env` to `.env.pre-inbox`, and a
failed deploy puts `.env` back. Existing lines are never changed; if `BROKER_BIND` exists and is not
`127.0.0.1`, the script stops in preflight. Values for missing lines: `BROKER_BIND=127.0.0.1`;
`INBOX_DATA_DIR` from the `INBOX_DATA_DIR` key in `deploy.env` (default `/var/lib/havenlab-inbox`);
`INBOX_ALLOWED_ORIGINS` from the `INBOX_ALLOWED_ORIGINS` key in `deploy.env`, or else the origin of
`HAVEN_URL` when that is https. If the origins line is missing and neither gives an https origin,
the script stops in preflight. `-DryRun` prints the lines that would be added and writes nothing.
The script checks, backs up, deploys broker then site, verifies, and rolls back
by itself on any failure. The last line is `PASS inbox <version>` or
`FAIL <step>: <reason> (rolled back: yes|no)`; the full log is written to
`D:\_dev\_scratch\homelab-inbox-deploy-<timestamp>.log`. Afterwards run `inbox set-passcode`
on the container once (it prints the one-time setup code). The inbox stays off until
`inbox enable`.

## Manual fallback

Use this only if the one-command deploy is not available. About 15 minutes. Run from the repo
on Windows PowerShell, one command per line. Placeholders: `<CTID>` (container id),
`<lxc-user>@<lxc-host>` (your ssh config entry), `<data-dir>` (the inbox data folder, outside
the web root, e.g. under `/var/lib`). Values come from your ssh config and Proxmox; none are
stored in this repo. `deploy.ps1`/`restore.ps1` read `LXC_USER`, `LXC_HOST`, `LXC_PATH`.
Drop `sudo` if you log in to the container as root. Broker first, then the static site.

## 1. Snapshot the container (2 min)

Proxmox host console: `pct snapshot <CTID> pre-inbox-s1s2-YYYYMMDD`
UI: Datacenter > node > CT `<CTID>` > Snapshots > Take Snapshot.
(Or confirm a vzdump backup from the last 24 h under Datacenter > node > CT > Backup.)

## 2. Data folder and env entries (3 min)

```powershell
ssh <lxc-user>@<lxc-host> "sudo install -d -m 700 -o <service-user> <data-dir>"
ssh <lxc-user>@<lxc-host> "sudo cp -p /opt/havenlab-broker/.env /opt/havenlab-broker/.env.pre-inbox"
```

Add to `/opt/havenlab-broker/.env` (names only here): `INBOX_DATA_DIR` (`<data-dir>`),
`BROKER_BIND` (`127.0.0.1`; S2 refuses to start without it) and `INBOX_ALLOWED_ORIGINS`
(`https://<dashboard-host>`; the container's nginx rewrites `Host`, so without it S2 logins and
config saves get 403). Optional: `INBOX_OWNER_LABEL`.

## 3. Broker: stamp, back up DB, swap, restart (3 min)

```powershell
.\scripts\lxc\deploy-broker.ps1
```

This bundles `server.mjs`, copies it with `deploy-broker.sh` to the container and runs it:
new `releases/<stamp>/`, DB copy in `<data-dir>/deploy-backups/`, symlink swap, explicit
`systemctl restart havenlab-broker`, health check, automatic rollback (program and DB) on failure.

## 4. Static site (2 min)

```powershell
git checkout main
git pull
.\deploy.ps1
```

`deploy.ps1` runs `npm run check`, backs up the live web root into `backups\lxc-<stamp>`, then
syncs `dist/` only. It does not touch the broker.

## 5. nginx

No nginx change is needed for S1 or S2. If you ever change the site file, run `sudo nginx -t`
before `sudo systemctl reload nginx`. Proxy-manager settings (HSTS) are in `docs/inbox/npm.md`.

## 6. Checks and owner setup (4 min)

```powershell
ssh <lxc-user>@<lxc-host> "systemctl is-active havenlab-broker"
ssh <lxc-user>@<lxc-host> "curl -fsS -o /dev/null -w '%{http_code}\n' http://127.0.0.1/"
ssh <lxc-user>@<lxc-host> "curl -fsS http://127.0.0.1/api/health"
ssh -t <lxc-user>@<lxc-host> "sudo -u <service-user> sh -c 'set -a; . /opt/havenlab-broker/.env; set +a; node /opt/havenlab-broker/server.mjs inbox set-passcode'"
```

Expect `active`, `200`, and `{"ok":true,"version":"0.2.0"}`. `set-passcode` prints a one-time
setup code (24 h). Then in the browser: the dashboard loads as before, the version chip shows
`v0.2.0`, the pencil opens login, and passcode + setup code start the QR enrolment. The inbox stays off until `inbox enable` (same `sh -c` wrapper as above);
after enabling, the Inbox button and badge appear in the header.

## 7. Rollback

1. Static site: `.\restore.ps1` (latest backup) or `.\restore.ps1 -List` then `-Stamp <stamp>`.
2. Broker program and DB, on the container:
   `sudo systemctl stop havenlab-broker`
   `ls /opt/havenlab-broker/releases <data-dir>/deploy-backups`
   `sudo cp <data-dir>/deploy-backups/inbox-<stamp>.db <data-dir>/inbox.db` and remove
   `inbox.db-wal` / `inbox.db-shm` (skip if there was no DB before)
   `sudo ln -sfn /opt/havenlab-broker/releases/<previous>/server.mjs /opt/havenlab-broker/server.mjs`
   (first inbox deploy: `releases/pre-symlink/server.mjs`)
   `sudo cp -p /opt/havenlab-broker/.env.pre-inbox /opt/havenlab-broker/.env`
   `sudo systemctl start havenlab-broker`
3. Last resort, Proxmox host console: `pct rollback <CTID> pre-inbox-s1s2-YYYYMMDD`.
