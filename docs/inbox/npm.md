# Reverse proxy settings (Nginx Proxy Manager)

The broker listens on 127.0.0.1 only (`BROKER_BIND=127.0.0.1` is required). The proxy is the only
way in, so these settings are made by hand on the proxy host for the dashboard. No bot has access
to the proxy admin.

## Needed for S2

1. **SSL tab:** keep *Force SSL* on. The session cookie is `Secure`, so login only works over HTTPS.
2. **HSTS:** leave NPM's *HSTS Enabled* toggle **off** (it adds `preload`, which is hard to undo).
   Instead paste this in the proxy host's *Advanced* tab:

   ```nginx
   add_header Strict-Transport-Security "max-age=86400" always;
   ```

   After a week with no problems, change it to the final value:

   ```nginx
   add_header Strict-Transport-Security "max-age=31536000" always;
   ```

   No `includeSubDomains`, no `preload`. Check with `scripts/prod-probes.sh https://<dashboard-host>`.
3. Do not add any `Access-Control-Allow-*` headers. The panel is same-origin only.
4. Keep the default `Host` forwarding; the broker compares `Origin` with the host it receives.

**What HSTS does:** it tells the browser "for this site, only ever use HTTPS, for the next N
seconds". After the first visit the browser upgrades every `http://` link itself, so nobody on the
network can serve a plain-HTTP copy of the login page. It can't be undone remotely until max-age
runs out, which is why it starts short and leaves subdomains out.

## Body size

S2 needs nothing: every request is at most 64 KB, under the nginx default of 1 MB.
S4 (attachments, 20 MB per upload) will need this in *Advanced*:

```nginx
client_max_body_size 20m;
```
