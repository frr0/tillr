# Engines

[Back to the README](../README.md)

Sign-in, API keys and provider terms are covered in [Authentication and billing](authentication-and-billing.md).

## OpenCode

OpenCode chats need `opencode` installed (`~/.opencode/bin/opencode`, or set `TILLR_OPENCODE_BIN`) and signed in with `opencode auth login`. Only OpenCode (`opencode/*`) and GitHub Copilot (`github-copilot/*`) models are offered; other providers are hidden because they may bill per token. Tool permissions are auto-approved.

## Copilot

GitHub Copilot chats need the `copilot` CLI installed (on `PATH`, `~/.local/bin/copilot`, or set `TILLR_COPILOT_BIN`) and signed in with `copilot login`. tillr drives it over the Agent Client Protocol (`copilot --acp`). Tool permissions go through the tillr permission policy; with no policy, `--allow-all` is used. Chat history listing and extension toggles are not supported yet.

## Grok

Grok Build chats need the `grok` CLI installed (on `PATH`, `~/.grok/bin/grok`, or set `GROK_BIN`) and signed in via browser sign-in (`grok`) or `XAI_API_KEY`. tillr drives it over the Agent Client Protocol (`grok agent stdio`). Chat history listing and extension toggles are not supported yet.

## Mistral

Mistral Vibe chats need the `vibe-acp` binary installed (on `PATH`, `~/.local/bin/vibe-acp`, or set `TILLR_VIBE_ACP_BIN` / `VIBE_ACP_BIN`) and signed in via `vibe --setup` or `MISTRAL_API_KEY`. tillr drives it over the Agent Client Protocol (`vibe-acp`). Chat history listing and extension toggles are not supported yet.

## Claude token usage

Claude chats start without the claude.ai account connectors (Notion, Calendar, ...) and without the skills and plugins synced from claude.ai: they add about 24k tokens to a two-request turn. Local MCP servers and `~/.claude/skills` still load.

- Connectors: turn on **claude.ai connectors** in the MCP list, for every chat (global toggle) or for one chat (custom MCP selection).
- Synced skills/plugins: set `"syncClaudeAiSkills": true` / `"syncClaudeAiPlugins": true` in `~/.claude/settings.json`.

## Default model

Every model picker has a **Default** option (no model selected), with a line saying what it means for the agent:

| Agent | Default |
| --- | --- |
| claude | `--model` is omitted, so the CLI default applies (or `ANTHROPIC_MODEL` / `model` in `~/.claude/settings.json`). |
| agy | Print mode uses `model` from agy's `settings.json`. The ACP path (used when tillr's MCP server is on) ignored it in testing and started on Gemini Neon (High). |
| opencode | tillr picks a free OpenCode model for new chats. |
| codex | The Codex CLI config or built-in default. |
| copilot | Copilot's own `auto`, the only real automatic routing. |
| kimi | Not verified (CLI not installed). |
| grok | Chosen by the Grok CLI settings. |
| mistral | Chosen by the Mistral Vibe settings. |
| native | The model configured in Settings for the billing mode. |
