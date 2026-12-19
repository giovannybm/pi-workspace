# Changelog

## [0.3.0] - 2026-12-17

### Added
- Native ACP `elicitation/create` support (form & URL modes) with Pi TUI dialogs (`select`, `confirm`, `input`, and interactive multi-select toggle loop), plus cross-extension FIFO dialog locking (`dialog-lock.ts`) so concurrent questions never overwrite each other.
- Richer permission prompt titles (showing kind, file locations, and redacted command/path preview) and automatic routing of non-approval question prompts even when `permissionPolicy` is `allow-always`.
- Automatic Pi MCP server inheritance into `agy acp` (`mcp-bridge.ts`): merges `pi.getMcpServers()`, `~/.pi/agent/mcp.json`, and trusted project `.pi/mcp.json` (with `${VAR}` and `!command` interpolation, plus override-only `enabled: false` rules) into ACP `mcpServers` for HTTP and stdio servers.
- New `/agy-mcp [list|on|off|reload]` command to inspect, toggle, or reload inherited Pi MCP servers without duplicating configuration in Antigravity.

## [0.2.0] - 2026-12-11

### Added
- Native Pi model provider (`antigravity/*`) visible in `pi --list-models` and `/model`, with live `agy models` discovery, `thinkingLevelMap`, streaming thoughts/text, image blocks, and mid-session conversation handoff.
- Global persistent configuration in `~/.pi/agent/antigravity-acp.json` defaulting to `permissionPolicy: "allow-always"` and `defaultMode: "auto"` (matching Pi's non-nagging workflow).
- Antigravity-only orchestration & `/swarm` support: `/swarm`, `/teamwork`, `/boost`, `/plan`, `/goal`, `/grill-me`, `/browser`, `/run-workflow`, `/agy-orch`, `/agy-agent`, and dynamic `antigravity_orchestrate` tool active exclusively while an `antigravity/*` model is selected, with live worker/subagent & plan progress widget.

## [0.1.0] - 2026-12-07

### Added
- Initial hybrid Pi ↔ Google Antigravity ACP bridge (`@pi-workspace/pi-antigravity-acp`).
- Reusable `@pi-workspace/acp-client` stdio JSON-RPC client with held-session reuse, load-replay suppression, secret redaction, fail-closed permission parking + memory, native diff extraction, and quota notice detection.
- Custom Pi tools `antigravity_prompt` and `antigravity_session`.
- Interactive commands `/agy`, `/agy-attach`, `/agy-status`, `/agy-doctor`, `/agy-session`, `/agy-mode`, `/agy-model`, `/agy-permissions`, `/agy-cancel`, and `/agy-reset`.
