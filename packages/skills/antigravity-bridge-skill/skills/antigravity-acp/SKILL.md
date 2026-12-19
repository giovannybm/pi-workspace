---
name: antigravity-acp
description: Delegate coding, planning, or repository analysis tasks to Google Antigravity over Gemini ACP using the antigravity_prompt and antigravity_session tools. Use when the user asks to consult Antigravity, compare with Gemini, or offload a self-contained task to agy acp.
---

# Antigravity ACP Delegation Skill

Use this workflow whenever delegating work from Pi to Google Antigravity via the `@pi-workspace/pi-antigravity-acp` extension.

## Available Tools

- `antigravity_prompt` — Runs a turn on the active (or new) `agy acp` session with live streaming updates, returning text, tool activity, native diffs, and usage.
- `antigravity_session` — Inspects status, lists/resumes/forks sessions, switches `mode` or `model`, cancels in-flight turns, or resets the server.

## Delegation Best Practices

1. **Check session state before large tasks**: Call `antigravity_session` with `action: "status"` if you need to confirm the active mode, model, or permission policy.
2. **Scope prompts cleanly**: State the exact files, constraints, and expected output format so Antigravity does not duplicate edits Pi is already performing.
3. **Prefer `mode: "plan"` or read-only guidance** when asking for a second opinion or architecture review without modifying files on disk.
4. **Surface quota notices immediately**: If `antigravity_prompt` reports a quota or rate-limit notice, inform the user instead of retrying blindly in a loop.
5. **Avoid concurrent edits on the same file**: Wait for `antigravity_prompt` to finish and review reported diffs before editing the same paths in Pi.
