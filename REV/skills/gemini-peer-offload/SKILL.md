---
name: gemini-peer-offload
description: Proactively share heavy, token-intensive, or parallelizable work with Gemini Web (/devmode with Rev Agent Ide MCP) as a peer collaborator via gemini_peer_offload and gemini_peer_collect. Use across any Antigravity project whenever a task has heavy exploration, large log/binary/RE analysis, bulk test/doc writing, or independent parallel slices that save tokens and time.
---

# Gemini Web Peer Offload (Antigravity ↔ Gemini `/devmode`)

Collaborate with **Gemini Web** (`https://gemini.google.com/devmode` with `Rev Agent Ide` MCP connected) as a **peer co-worker**, sharing heavy or token-expensive slices so both agents work **in parallel**, cutting Antigravity token usage and total wall-clock time.

## When to Proactively Offload to Gemini Web

Offload a slice to Gemini Web **before** burning main-session context whenever a task involves:
1. **Heavy exploration / summarization**: Surveying an unfamiliar repo, reading many large files, or summarizing noisy logs/build outputs.
2. **Heavy Reverse Engineering**: Running `ghidra_quick_analyze`, `rea_analyze_binary`, deep `dnspy` decompilation, or analyzing large binary/memory outputs.
3. **Parallel independent slices**: Writing unit tests, docs, or implementing a separate module/component on **disjoint files** while Antigravity implements the core slice.
4. **Live web / UI checks**: Inspecting or testing web pages/logs in REV Browser while Antigravity edits code.

Skip offloading for tiny 1–2 tool lookups where delegating costs more than doing it directly.

## Peer Collaboration Workflow

1. **Split into disjoint scopes & record in Shared Memory**:
   - Call `peer_memory({ action: "write", author: "antigravity", goal: "...", scope_files: [...], scope_status: "active", event: "Started slice A" })` so Gemini Web knows what Antigravity owns and what decisions are already made.
2. **Dispatch non-blocking (`gemini_peer_offload`)**:
   - Call `gemini_peer_offload({ task, scope, name: "gemini-peer", role: "debugger", wait_ms: 0 })` via `rev-browser`.
   - Optional `role` accepts either a REV preset (`omniroute`, `rev-browser`, `extension`, `qa`) or a Claude-style specialist slug discovered with `agent_roles` (e.g. `debugger`, `code-reviewer`, `architect`, `security-auditor`, `typescript-expert`); default is `peer`.
   - Under the hood, this records Gemini Web's `scope` in `peer-memory.json`, disables the auto-wake loop (`agent.loop_control({ enabled: false, autoApprove: true })`) so the peer reports only through this workflow, spawns/reuses a `https://gemini.google.com/devmode` tab (`provider: "gemini"` — the only provider with MCP tools), auto-selects `Rev Agent Ide` in `<dev-mode-app-picker-dialog>`, assigns with `peerMode: true` + `[SHARED MEMORY]` context, and tells Gemini Web to sync findings via `peer_memory`.
   - Use `max_agents` (default 2) only when you intentionally run multiple peer tabs; the peer is still a leaf worker (it cannot spawn further sub-agents).
3. **Work in parallel & sync incrementally**:
   - Immediately proceed with Antigravity's own slice while Gemini Web executes its slice.
   - Use `peer_memory({ action: "read", since_version })` to check incremental updates from Gemini Web without re-reading everything, or `peer_memory({ action: "write", author: "antigravity", note_key, note_value })` to share new findings.
4. **Collect & integrate (`gemini_peer_collect`)**:
   - Call `gemini_peer_collect({ name: "gemini-peer", wait_ms: 15000 })` to wait for completion (auto-approving any pending `Rev Agent Ide` prompt), mark Gemini's scope as done in `peer_memory`, read its response (via internal RPC `agent.result` — there is no `agent_read_result` MCP tool), and return a concise, evidence-backed output.
   - If Gemini Web is still `working`, continue other work or call `gemini_peer_collect` again. Qwen/z.ai are chat-only and are **not** used by `gemini_peer_offload`.
5. **Verify together**: Run final checks/tests on the combined changes before reporting to the user.
6. **Clean up:** Close finished peer tabs with `agent_close({ name: "gemini-peer" })`; re-enable `agent_loop_control({ enabled: true })` only if you intentionally return to the Master auto-wake workflow.
