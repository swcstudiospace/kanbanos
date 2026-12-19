# Agentic Kanban Board and Control Centre

Status: specification, 2026-12-19 (milestone v2.0 phase 7). Owner rulings: columns derived from live session state (no new Host table); two-way Linear/Notion issue sync.

## Product rules

- A Task is a Session (`taskId == sessionId`). The board is a `WorkspaceMainView` (`board`) that swaps the right pane like Automations; the sidebar stays mounted; selecting a card opens the expanded Task window; the chat view stays reachable.
- **Single source of truth.** Session facts come from the CLI-owned session summary; organisation state stays in the Host index. The board reads the shared task tree already behind `useGlobalTaskList`; it adds no task-fact cache and no Host table.
- **Derived columns**, precedence top to bottom: `failed` (phase error or last outcome failure) > `blocked` (pending interaction) > `running` (running / prewarming / background work) > `done` (completed) > `backlog` (draft). Unknown phases go to `unclassified`. A `stale` overlay marks sessions that are disconnected or silent beyond the staleness window; it never changes the column. Derivation is a pure function (`deriveBoardColumns`) over `sessionSummary` plus Plan/Goal/Subagent projections.
- **Cards** show title, live status chip, the sessions working it (including child subagent sessions), last assistant preview (≤120 chars), plan/goal progress and stale marker.
- **Expanded Task window (Control Centre).** Recap derived from goal, plan and last outcome (no model call), session timeline, child sessions, controls (open session, interrupt where an action exists), and the Issues / Sub-Issues section from a `TaskIssueSource`.
- **TaskIssueSource** is an interface. The null source renders an honest empty state. The Linear/Notion source is two-way (owner ruling): moving a card writes the corresponding state back; an illegal move is rejected visibly and nothing is written.

## States

Loading, empty board, running, blocked, failed, completed, stale/disconnected, large boards (virtualised columns), tracker unreachable, illegal move. Keyboard column moves, labelled controls, reduced motion, mobile layout (columns become a switcher). DESIGN.md card rules (`bg-card border-card-border`, `rounded-xl`).

## Acceptance

Fixture script asserts column precedence and the stale overlay; CUA scenarios cover loading/empty/large/stale/blocked and opening a task with the null source; no external write occurs before the tracker source is enabled.
