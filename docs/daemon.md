# The tillr daemon

[Back to the README](../README.md)

## Run from source

```bash
npm install
npm run build
npm --workspace=@tillr/daemon run start
```

On first run, the daemon creates `~/.config/tillr/config.json` with a random 64-char Bearer token, binds to your Tailscale IPv4 (`tailscale ip -4`), and prints a pairing URI:

```text
Pairing URI: tillr://100.x.y.z:7890?token=...
```

To run persistently in the background, install it as a per-user service (Linux, `systemd --user`):

```bash
tillr-daemon service install        # in dev: node packages/daemon/dist/index.js service install
tillr-daemon service status
tillr-daemon service uninstall
```

`service install` writes `~/.config/systemd/user/tillr-daemon.service` (honours `XDG_CONFIG_HOME`) pointing at the current binary, then enables and starts it. If a legacy `helm-daemon.service` is already installed, `service install` updates that unit in place (keeping its name) unless you uninstall it first. Other useful commands: `tillr-daemon pair` (pairing URI plus QR code), `tillr-daemon serve --local-only` (bind only 127.0.0.1) and `tillr-daemon version`. By default the daemon listens on 127.0.0.1 and on the configured host (e.g. your Tailscale IP). New configs default the projects root to `$TILLR_PROJECTS_ROOT`, else `~/Progetti` if it exists, else your home directory.

**Windows:** `service install` registers a per-user Task Scheduler task `tillr-daemon` (trigger: your logon, restarts on failure) from `%LOCALAPPDATA%\tillr\tillr-daemon.xml`, which runs the launcher `%LOCALAPPDATA%\tillr\tillr-daemon.cmd` hidden via `conhost.exe --headless`, and starts it. `service status` and `service uninstall` work the same way; restarts from inside the daemon go through a detached WMI-launched PowerShell helper. Opt-in remote access works the same way: enabling it writes the task XML and launcher, then a detached WMI-launched PowerShell helper starts or restarts the daemon on the Tailscale address, and disabling stops/deletes the task and removes those files. The Tailscale CLI is taken from `PATH`, falling back to `%ProgramFiles%\Tailscale\tailscale.exe` (and `%ProgramFiles(x86)%` if present).

**macOS:** `service install` writes a launchd LaunchAgent at `~/Library/LaunchAgents/dev.tillr.daemon.plist` (label `dev.tillr.daemon`, runs at login and restarts on exit, logs to `~/Library/Logs/tillr/daemon.log`) and loads it with `launchctl bootstrap gui/<uid>`. `service status` and `service uninstall` work the same way. Opt-in remote access works the same way: enabling it writes the LaunchAgent, then a detached `launchctl bootstrap`/`kickstart -k` restarts the daemon on the Tailscale address, and disabling runs a detached `launchctl bootout` and removes the plist. The Tailscale CLI is taken from `PATH`, falling back to `/Applications/Tailscale.app/Contents/MacOS/Tailscale`.

**Migrating from `shellgui-daemon.service`:** stop and disable the old unit first (`systemctl --user disable --now shellgui-daemon`), then run `service install` as above. On start the daemon moves the contents of `~/.config/shellgui` (and of `~/.config/helm`, from before the rename to tillr) into `~/.config/tillr` (entries already present in the new dir are left behind with a warning). `~/.config/{shellgui,helm}/worktrees` and `~/.local/share/{shellgui,helm}` (the General folder) stay where they are, because session history and git worktrees are keyed by path. Legacy `SHELLGUI_*` environment variables and `shellgui://` pairing URIs are still accepted.

**Legacy names:** the product was previously called Helm. Environment variables are read as `TILLR_*` first, then the legacy `HELM_*`, then `SHELLGUI_*`. `helm://` pairing URIs and an installed `helm-daemon.service` keep working; `service install` writes `tillr-daemon.service`.

## Desktop and terminal clients

`tillr` (desktop) and `lazytillr` (TUI) auto-start a local `tillr-daemon serve --local-only` when nothing is listening on the configured local port (default 7890). The daemon keeps running after the client exits, and concurrent clients share one daemon through `~/.config/tillr/daemon.lock`.

- The binary is looked up in `$TILLR_DAEMON_BIN`, next to the client executable, `~/.local/bin`, then `PATH`.
- Daemon output goes to `~/.local/state/tillr/daemon.log` (falls back to `~/.config/tillr/daemon.log`).
- Auto-start is skipped with `--url`/`TILLR_URL`, when `config.json` points at a non-local host, or with `--no-autostart` / `TILLR_NO_AUTOSTART=1`.
- A warning is shown when the daemon and client versions are incompatible.
