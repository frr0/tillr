# Skills and MCP servers

[Back to the README](../README.md)

## Shared skills

Put a skill in `~/.agents/skills/<name>/SKILL.md` and every engine can use it. codex, copilot, kimi, grok, mistral, opencode and agy read that folder themselves. claude only reads `~/.claude/skills`, so tillr links each shared skill there (before a claude chat starts and when the claude catalog is opened); it never overwrites or removes anything, and a name clash is reported instead. The native agent gets a `skill` tool.

To limit a skill to some engines, add this to its frontmatter:

```yaml
---
name: my-skill
description: What it does and when to use it.
metadata:
  tillr-engines: "claude, native"
---
```

This is enforced for claude and native only; the other engines still load the skill by themselves, and the catalog says so. Turning skills off (or safe mode) has no effect on agy over ACP, kimi, grok and mistral, which offer no switch for it; the chat shows a notice.

### Shared items: MCP servers and skills

Common tillr MCP servers and the skills above can be switched off for every engine (`POST /api/extensions/shared/toggle`); the server definition and the skill files are kept. `POST /api/skills` creates a new skill and never overwrites one.

Skills can also be browsed from the public [Awesome Claude Skills](https://github.com/ComposioHQ/awesome-claude-skills) catalog (`/api/browse/skill`). Before installing, a preview lists the files of one exact commit, the commands that would run by themselves (hooks, `` !`cmd` ``), the environment variables mentioned and any warnings. Only those previewed bytes are written, only after confirmation, never over an existing skill, and nothing is executed. The preview helps you judge third-party content; it does not make it safe. For skills, tillr contacts only `api.github.com` and `raw.githubusercontent.com`, anonymously.

MCP servers can be browsed the same way (`/api/browse/mcp`): the list is [Awesome MCP Servers](https://github.com/punkpeye/awesome-mcp-servers), and an entry is installable when the [official MCP Registry](https://registry.modelcontextprotocol.io) has an active server for that same GitHub repository that tillr supports (npm, PyPI or OCI package over stdio, or a streamable HTTP address). Anyone can publish a registry entry pointing at someone else's repository, so entries outside the owner's verified `io.github.<owner>/` namespace carry a warning. The preview shows the exact command or URL, the variables to fill in and the warnings. Installing only adds the server to tillr's common MCP servers, without auto-approval, and runs nothing; the package is downloaded and run when an agent first uses it, with your permissions. Package versions are pinned, extra runner options, environment variables that change how programs load and secrets on the command line are refused. For these lookups tillr also contacts `registry.modelcontextprotocol.io`, anonymously.

- A disabled server is never injected or auto-allowed. When all servers of an engine are off, the engine's own ones do not come back (claude stays in strict mode). opencode gets a deny rule and codex `enabled=false` for its own server with the same id; agy, copilot, kimi, grok and mistral have no such switch and the UI says so.
- A disabled skill is turned off per session for claude (`skillOverrides`), native, opencode and codex. agy, copilot, kimi, grok and mistral still load it by themselves.
