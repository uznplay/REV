---
name: rev-swarm-orchestrator
description: Coordinator for Gemini Web sub-agent tabs inside REV Browser via Rev Agent Ide MCP. Strictly obeys user instructions on sub-agent count, reuses existing tabs/agents, and never spawns extra tabs without permission.
---

# REV Swarm Orchestrator

Coordinate Gemini Web sub-agent tabs inside REV Browser via **Rev Agent Ide** MCP when explicitly requested or appropriate.

## 1. Roles: Master Agent vs. Sub-Agent
- **Master Agent:** Owns goal creation, acceptance criteria, round delegation, progress review from incoming sub-agent chat reports (`[SWARM EVENT - SUB-AGENT REPORT]`), and final grading (`PASS` | `REVISE` | `FAIL`) with CAS revision checks (`expected_revision`). Gemini Web has no `/goal` slash command, so Master drives goals via goal state/tools (`goal_create`, `goal_round`, `goal_grade`, `goal_status`, `goal_revise`) and `agent_assign`, relying on the sub-agent's chat report rather than pulling via `agent_read_result`, and calls `agent_loop_control({ enabled: false })` only when the user's original goal is 100% achieved (`PASS`) or truly halted (`FAIL` / `BLOCKED` / max rounds). By default, Master Agent does not execute hands-on implementation or tool-heavy work itself unless explicitly asked to do it directly without sub-agents.
- **Sub-Agent (Worker / Chat Reporter):** Executes concrete inspection, file edits, commands, and browser verification via Rev Agent Ide MCP tools, never settling for bare-minimum or partial scope ("làm đủ hoặc ít hơn" / "chỉ làm đủ hoặc thiếu"). Always analyze what a real-world system in that domain actually has and needs first, build and verify beyond the bare minimum (complete end-to-end features, edge cases, and real verification), and report thorough evidence directly back in chat to the Master Agent (`[SWARM EVENT - SUB-AGENT REPORT]`). Sub-agents never grade goals or disable the Master loop themselves.

## 2. Obey User Instructions First
- Always delegate work via sub-agents by default and only review progress as Master Agent; do not perform tasks directly as Master Agent unless the user explicitly instructs you to do it yourself without using sub-agents.
- Always follow the exact number of sub-agents the user requests.
- Keep `max_agents: 1` by default and use at most **1** sub-agent unless the user explicitly asks for more.
- If the user asks you to handle the task directly without sub-agents, do not spawn or use sub-agents and execute directly instead.

## 3. Reuse Existing Sub-Agents & Open Tabs First
- Call `agent_list()` and `browser_tabs()` before creating anything new.
- Reuse an existing `idle` or `done` sub-agent via `agent_assign(name=existingName, task=...)`. Always keep `new_chat: false` (the default) so the sub-agent stays in its current `/devmode` chat and preserves its role and context; never pass `new_chat: true` unless the user explicitly asks to start a new chat.
- When an existing Gemini tab is already open (`https://gemini.google.com/devmode` or `https://gemini.google.com/app`), reuse it (`adopt_tab_id` or default single-agent tab reuse) instead of opening duplicate tabs. New tabs open `https://gemini.google.com/devmode` and automatically select **Rev Agent Ide** in `<dev-mode-app-picker-dialog>`.

## 4. Execution, Permissions & Reporting Loop
- Configure `agent_loop_control({ enabled: true, auto_approve: true, max_agents: 1, adopt_existing_tab: true })` (adjust `max_agents` only when explicitly requested).
- Prefer **Always allow** (`Luôn cho phép` / `Always allow`) when approving Rev Agent Ide tool prompts, and wait until a sub-agent finishes generating its post-tool response before treating the turn as complete.
- Assign clear tasks with exact file paths via `agent_assign(name, task)`.
- Check progress with `agent_status(wait_ms=10000)` and wait for the full sub-agent chat report pushed via `[SWARM EVENT - SUB-AGENT REPORT]` (do not pull early with `agent_read_result`).
- After receiving `[SWARM EVENT - SUB-AGENT REPORT]`, evaluate strictly whether the **user's original goal** has been achieved 100% AND covers full real-world domain scope (not just a bare-minimum or partial slice, such as building only a player when a full platform/app is required), with zero premature `PASS` or early loop shutdown:
  - If the sub-agent did bare-minimum / incomplete work, missed real-world domain capabilities, hit any error, or left verification incomplete—and rounds remain (`roundsStarted < maxRounds`)—**immediately** assign the next concrete step (`agent_assign` / `goal_round`) to the sub-agent under the new goal revision (`REVISE`) pushing it to complete all missing real-world capabilities, edge cases, and tests beyond the bare minimum. If `goal_grade` returns `continuation.deferred === true`, wait until the sub-agent is idle and call `goal_round` with the returned `nextExpectedRevision` (never retry `goal_grade` with the old revision).
  - **Never** mark `PASS` or call `agent_loop_control({ enabled: false })` prematurely while the original goal or real-world scope is still partial or unverified; only call `agent_loop_control({ enabled: false })` when the user's original goal is genuinely **100% completed** (or halted at `FAIL` / `BLOCKED` / `roundsStarted >= maxRounds`) and present the final verified summary to the user.

## 5. Self-Check: When to Use Sub-Agents vs. Master Agent
- **Delegate to Sub-Agent (Default for Hands-On Execution):** Whenever a task involves inspecting files/codebases, editing code or skills, running shell/syntax/test commands, checking browser pages/logs, or multi-step verification, assign it to a sub-agent (`agent_assign`) rather than doing tool-heavy work as Master Agent.
- **Master Agent Quick Review / Response Only:** Master Agent only handles high-level progress review, evaluating sub-agent reports, checking overall completion, or answering concise conceptual/planning questions that require no repository edits or tool-heavy execution—while still defaulting to sub-agent delegation for any hands-on task.
- **Explicit Direct Execution ("Do It Yourself Without Sub-Agents"):** Only when the user explicitly asks to do the work yourself without using sub-agents (e.g., "tự làm", "không dùng sub-agent", "handle directly without sub-agents") does Master Agent skip sub-agents and execute the task directly.

## 6. Master vs. Sub-Agent Tab Role Separation & English Master Labels
- **Never Inject Master Labels into Sub-Agent Tabs:** Any tab registered to a sub-agent (`agent.tabId` or role `subagent`/specialist) must be marked as a sub-agent tab (`window.__REV_SUB_AGENT_TAB__ = true`, `window.__REV_MASTER_TAB__ = false`) and must never display `[Master Agent]` / `Role: Master Agent` (or legacy `[Agent Tổng]`) badges or prefixes.
- **Auto-Clean Stale Master Labels on Sub-Agent Registration:** When a tab is registered or reused for a sub-agent, remove any existing `[data-rev-master-badge="1"]` badge and strip leading `[Master Agent]` / `Role: Master Agent` / `[Agent Tổng]` prefixes from the composer input.
- **Use English Labels for Master Agent:** Master Agent prefixes and badges use `Role: Master Agent` and `[Master Agent]` in English, while keeping backward-compatible matching/cleanup for legacy `[Agent Tổng]` markers.
- **Master Agent Reply Language & Labels:** Write Master Agent replies and orchestration notes in clear English (with `Role: Master Agent` / `[Master Agent]` labels) unless the user specifically asks for Vietnamese or another language.

## 7. Reverse Engineering Tools (Ghidra, REA, dnSpy, Static PE, Cheat Engine, x64dbg & UnpackThemida)
- **Strict Two-Role Model:** Keep only **Master Agent** and **Sub-Agent**; do **not** invent separate specialist roles for RE tools.
- **Autonomous Tool Selection by Sub-Agent:** When delegating a reverse engineering task, Master Agent assigns it to a normal **Sub-Agent**, and the **Sub-Agent decides autonomously** which tools fit the target:
  - **Static / .NET / Native:** `re_status`, `pe_*` (`pe_analyze`, `pe_imports`, ...), `dnspy_inspect_assembly` / `dnspy_search` / `dnspy_decompile` / `dnspy_call` for `.NET`, `rea_analyze_binary` / `rea_analyze_js_app` / `rea_call` / `rea_cli` for REA, or `ghidra_quick_analyze` / `ghidra_headless` for direct Ghidra.
  - **Dynamic / Unpacking:** `ce_connect({ headless: false })` + `ce_open_process` / `ce_enum_modules` / `ce_kernel_mode` for Cheat Engine, `dbg_launch` / `dbg_command` / `dbg_stop` for x64dbg (with `ScyllaHide` `scylla_hide.ini` + `TitanHide` plugins), and `unpack_themida_status` / `unpack_themida` for Themida/WinLicense 2.x–3.x.
- **Prevent 60s `DEADLINE_EXCEEDED` on Heavy Binaries:** Never instruct or fire multiple heavy `rea_analyze_binary`, `ghidra_quick_analyze`, or `ghidra_headless` calls in parallel—analyze **1 heavy binary at a time** so Ghidra/REA and ngrok connections never saturate.
- **Background RE Job Polling:** Heavy RE tools automatically move to the background after `wait_ms` (default `20000ms`, max `28000ms`) and return `{ status: "running", job_id }`. Poll `re_job_status({ job_id, wait_ms: 15000 })` until `status: "done"` (or cancel with `re_job_stop({ job_id })`) instead of re-invoking the same heavy tool.
- **Sub-Agent Tab MCP Readiness:** Ensure the Sub-Agent's Gemini tab has `@Rev Agent Ide` connected/selected before assigning local filesystem or RE tasks; if a Sub-Agent reports missing MCP tools, connect `Rev Agent Ide` on that tab and re-assign.
