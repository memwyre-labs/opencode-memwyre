# Memwyre Plugin for OpenCode (`@memwyre/opencode-plugin`)

Official OpenCode plugin providing persistent memory, live system prompt injection, custom Memwyre tools, and redacted incremental session capture.

## Features (v1.1.0)
- **System Prompt Injection (`experimental.chat.system.transform`)**: Injects workspace facts and relevant memories in place (`output.system.push(...)`).
- **Custom Tools (`tool`)**: Exposes `memwyre_search` and `memwyre_save` scoped directly to the active workspace.
- **Session Capture (`event`)**: Captures redacted conversation deltas (`source: "opencode"`) on `session.idle` / session completion.
- **Zero External Dependencies**: Uses built-in Node `fetch` and `node:sqlite`.

## Configuration (`opencode.json`)
```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["@memwyre/opencode-plugin"]
}
```
Set `MEMWYRE_API_KEY` or run `npx install-memwyre` (`~/.memwyre/credentials.json`).
