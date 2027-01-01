# Chrome extension

[Back to the README](../README.md)

A side panel client for your daemon (Chrome 116 or later).

1. Build it with `npm run build` (the output is in `packages/extension/dist`).
2. Open `chrome://extensions`, enable **Developer mode**, choose **Load unpacked** and select `packages/extension/dist`.
3. Click the tillr toolbar icon and pair with the pairing URI, or with host, port and token. Chrome asks for access to that host only. The host must be `localhost`, a Tailscale IP, a `*.ts.net` name, an `https://` address or (after a confirmation) a private IP, and the daemon must be up to date.

The extension never runs an agent without approvals. Only `claude` and `native` can ask for approval; `agy`, `codex`, `opencode`, `copilot`, `kimi`, `grok` and `mistral` are **read-only** (plan mode) there: they cannot change files or run commands, and have no browser tools (for ACP engines such as `kimi`, `grok` and `mistral`, read-only is enforced via permission requests unless the CLI itself is configured to auto-approve).

## Attaching from the page

The ❝ and 🖼 buttons attach the selected text or a screenshot of the visible tab to your next message; the right-click entries **Send selection to tillr** and **Send screenshot to tillr** do the same and open the panel. Nothing is sent until you press **Send**, and attaching gives the agent no access to the site. Only the visible area is captured, and Chrome allows the buttons only after you click the tillr icon on that tab (or use a right-click entry), until the tab moves to another site.

## Browser tools

A `claude` or `native` chat can open, read and operate one web page in the paired Chrome, through the extension. It is off by default and turned on per chat with the **Browser** switch, in the chat options of the app or in the side panel. The side panel does not have to stay open. Other engines cannot use it.

- A chat with Browser on runs with approvals (never `bypass`), and keeps doing so after it has used the browser, even once the switch is off. Turning it on applies from the next message; off applies at once.
- Only one chat controls the browser at a time; the others are told it is busy. **Stop** (in the app or the panel) ends control and turns that chat's access off.
- The agent reaches only its own tab (in a group titled "tillr"), or the tab you hand over with **Share this tab**. It never sees your other tabs.
- A new site waits for your click in Chrome on the computer (the tillr icon shows `!`): allow it for this chat, or **Always allow** it for every chat. Always-allowed sites can be removed in the panel settings.
- Clicks and typing ask too, in the chat; "Allow on this site" covers only links, toggles, checkboxes, ordinary text fields and searches. Anything that sends, buys, deletes, signs in or out, downloads or is not recognized always asks.
- Password, one-time code, payment, file and hidden fields are never used, and field values are never read.
- `localhost`, private and Tailscale addresses, your daemon and the Chrome Web Store are blocked. The check is on the address: a public name that resolves to a private IP is not detected.
