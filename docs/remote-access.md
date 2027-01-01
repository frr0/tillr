# Remote access

[Back to the README](../README.md)

## Pair & Use

1. Ensure Tailscale is connected on both PC and phone, or set up [remote access without it](#remote-access-without-tailscale).
2. Open **tillr** on your phone and paste the `tillr://...` (or `tillrs://...`) pairing URI printed by the daemon.
3. Tap **Test & Connect**, then tap **New Chat** to launch `agy` (`--sandbox --dangerously-skip-permissions`) or `claude` (`auto` / `bypassPermissions` / `plan`) in any project under your configured `projectsRoot`.

## Remote access without Tailscale

Set `remoteAddress` in `~/.config/tillr/config.json` to how clients reach this PC; leave it unset to use Tailscale. It accepts `https://host[:port]` (a reverse proxy or tunnel on this PC; the daemon then listens on loopback only) or a private IP (WireGuard, NetBird, LAN; the daemon also listens on it, over plain http, and the app asks you to confirm).

Restart the daemon after editing the file, then run `tillr-daemon pair`. You can also set it through the API (`null` clears it), which restarts the service by itself when remote access is enabled and the listening address changes:

```bash
curl -X POST http://127.0.0.1:7890/api/remote-access -H "Authorization: Bearer $TOKEN" \
  -H 'Content-Type: application/json' -d '{"address":"https://tillr.example.com"}'
```

Reverse proxy, minimal `Caddyfile` (Caddy gets the certificate itself; DNS must point to the PC, with ports 80 and 443 open):

```caddy
tillr.example.com {
	reverse_proxy 127.0.0.1:7890
}
```

Cloudflare Tunnel, after `cloudflared tunnel create tillr` and `cloudflared tunnel route dns tillr tillr.example.com`, with this `~/.cloudflared/config.yml`, then `cloudflared tunnel run tillr`:

```yaml
tunnel: <tunnel-UUID>
credentials-file: /home/<user>/.cloudflared/<tunnel-UUID>.json
ingress:
  - hostname: tillr.example.com
    service: http://127.0.0.1:7890
  - service: http_status:404
```

Cloudflare Access is not supported: the apps cannot do its login.

- Keep the generated token, or use one of at least 32 characters: with shorter ones, failed logins from the proxy's shared IP lock out valid clients too.
- Turning remote access off does not stop a proxy or tunnel on the same PC from reaching the daemon: stop it too.

## Cloudflare Quick Tunnel

Linux only (x64, arm64). tillr runs `cloudflared` as the user unit `tillr-tunnel`, which gives the daemon a random `https://<name>.trycloudflare.com` address: no Cloudflare account, domain or open port. An existing `cloudflared` on `PATH` is used, else tillr downloads a pinned, checksum-verified one. The auth token must be at least 32 characters.

Download, select and pair (with remote access on):

```bash
API=http://127.0.0.1:7890/api/remote-access
curl -X POST $API/tunnel -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"action":"install"}'
curl -X POST $API -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' -d '{"transport":"cloudflare"}'
curl $API -H "Authorization: Bearer $TOKEN"   # tunnel.state, pairingUri, qrText
```

Cloudflare can take several minutes (up to about 20) to publish a new address. Until it answers, `tunnel.state` is `publishing` and there is no pairing URI: repeat the last call until it is `ready`.

`action` also accepts `cancel` and `retry`; `transport` also accepts `tailscale` and `custom` (the saved `remoteAddress`). The config key is `remoteTunnel: "cloudflare"`, which takes precedence over `remoteAddress`.

- The daemon is publicly reachable while the tunnel is up, and listens on loopback only.
- Cloudflare terminates TLS and can see the traffic.
- Cloudflare offers quick tunnels for testing and development, with no uptime guarantee and at most 200 in-flight requests.
- The address survives daemon restarts, but changes after a reboot or a tunnel restart: then pair again.
- For a stable address, run a named tunnel and set it as a custom `https://` address (above).
