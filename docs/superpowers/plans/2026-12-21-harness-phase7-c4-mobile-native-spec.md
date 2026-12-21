# Harness phase 7 — C4: mobile UI for the native agent (spec / mockup)

Status: DRAFT, waiting for approval (UI spec gate). Follows C1 (#100), C2 (#102), C3 (#103).

## Goal

Make the `native` agent (BYOK OpenAI-compatible endpoint or local Ollama/vLLM) usable from mobile/desktop:
pick it, choose billing mode and model, and configure endpoints and the key in Settings.
Never subscription credentials.

## Mockups

### 1. New chat → "Select Subscription" sheet (`NewChatPage`, `NewChatSheet`)

```
┌ Select Subscription ───────────────────┐
│ [agy]      Antigravity     Google AI…  │
│ [claude]   Claude          Claude Max  │
│ [opencode] OpenCode        …           │
│ [codex]    Codex           ChatGPT …   │
│ [◆]        Native          API key or  │  ← new row, purple, new icon
│                            local model │
└────────────────────────────────────────┘
```

With Native selected, the new-chat options show a **Billing** row above Model:

```
 Billing   ( API key | Local )            ← segmented, default = config.native.billingMode
           ⚠ No API key — add it in Settings › Models   (only if API key mode and no key; Start disabled)
 Model     gpt-4.1-mini ▾                 ← list from /api/models?agent=native&billingMode=<mode>
           "Use the default model (<config model>)"
 Safe mode / permission rules             ← same as other agents (permission engine, phase 5)
 (no Effort, no Chrome, no slash commands)
```

### 2. Active chat (`ChatSettingsBar`, header)

```
 [◆ Native] [API key]  gpt-4.1-mini ▾  …
             └ read-only chip: billing mode is fixed at creation
```

No quota strip for native (as today for opencode/codex).

### 3. Settings › Models (`ModelsSettingsCard`)

```
┌ ◆ Native ──────────── API key or local model ┐
│ Default billing   ( API key | Local )        │
│ ── API key mode ──                            │
│ Base URL   https://api.openai.com/v1          │
│ Model      gpt-4.1-mini                       │
│ API Key    sk-…abcd   [Edit] [Remove]         │  ← existing provider-key section
│ ── Local mode ──                              │
│ Base URL   http://localhost:11434/v1          │
│ Model      qwen3:14b                          │
│                       [Save]                  │
└───────────────────────────────────────────────┘
```

## Acceptance criteria (desktop web + APK)

- **AC1** `native` is in `AGENT_ORDER` (last): visible in the new-chat picker, session filters, chats drawer, handoff targets, and Settings › Models, with its own icon (not Claude's).
- **AC2** In a new chat with Native selected, Billing shows API key / Local, defaulting to the daemon config. `billingMode` is sent in `CreateSessionRequest`.
- **AC3** API key mode without a configured key shows the warning and disables Start. A daemon 400 at creation surfaces as a readable error.
- **AC4** The model list comes from `/api/models?agent=native&billingMode=…` and reloads when billing changes. If the endpoint is unreachable (503), it shows "models unavailable" plus the default-model option, with no crash.
- **AC5** Effort, Chrome and the permission-mode presets of other agents are hidden for native. Safe mode and permission rules stay.
- **AC6** In an active chat, the billing mode is a read-only chip. Model can be changed as for other agents.
- **AC7** Settings › Models › Native edits default billing, base URLs and models (persisted in the daemon config via a new endpoint) plus the API key (existing endpoint). The key is never shown unmasked after save.
- **AC8** Layout works at phone width (APK, ~360 px) and desktop: no overflow, the segmented control fits on one line.

## Implementation split

- **C4a — daemon/shared** (small):
  - `GET/PUT /api/native/config` (no key, validated URLs/model ids, `saveConfigAtomic`);
  - forward `billingMode` in `/api/models?agent=native`;
  - client methods + tests.
- **C4b — mobile**:
  - `AGENT_ORDER` and icon;
  - billing row and request field in `NewChatPage` and `NewChatSheet`;
  - `OptionsSheet` gating;
  - `ChatSettingsBar` chip;
  - `ModelsSettingsCard` native section;
  - tests (newChatOptions, chatSettingsBar, setupScreen, handoff, sessions).

## Out of scope / deferred

- Switching billing mode on an active session.
- Per-model vision detection to disable image attachments (local models without vision return a provider error).
- Resume limits (rewind log after daemon restart, history token budget, image base64 dedup): separate PR.
