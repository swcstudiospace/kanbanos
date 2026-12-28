# Agentic Kanban Board and Control Centre

Status: specification, 2026-12-19 (milestone v2.0 phase 7). Owner rulings: columns derived from live session state (no new Host table); two-way Linear/Notion issue sync.

## Product rules

- A Task is a Session (`taskId == sessionId`). The board is a `WorkspaceMainView` (`board`) that swaps the right pane like Automations; the sidebar stays mounted; selecting a card opens the expanded Task window; the chat view stays reachable.
- **Single source of truth.** Session facts come from the CLI-owned session summary; organisation state stays in the Host index. The board reads the shared task tree already behind `useGlobalTaskList`; it adds no task-fact cache and no Host table.
- **Workspace scope.** The board only shows tasks of the current workspace (`workspaceIdentity`, else `workspacePath`), also while the next list is loading or after it failed. Switching workspace resets the board's view state (open Task window, move feedback, drag).
- **Derived columns**, precedence top to bottom: `failed` (phase error, failed goal, or an `error` last outcome while no new turn is running) > `blocked` (pending interaction) > `running` (running / prewarming / background work / compaction) > `done` (completed) > `backlog` (draft). Unknown phases go to `unclassified`. A `stale` overlay marks sessions that are disconnected or silent beyond the staleness window; it never changes the column. Derivation is a pure function (`deriveBoardColumns`) over `sessionSummary` plus Plan/Goal/Subagent projections.
- **Cards** show title, live status chip, the sessions working it (including child subagent sessions), last assistant preview (≤120 chars), plan/goal progress and stale marker.
- **Card facts.** The status chip comes from the column, pending interaction and phase. Plan progress is `sessionSummary.planProgress` (`{done, total}` counts only, derived by the CLI from the live plan; absent without a plan or for sessions seeded cold from storage). The Task window falls back to the session snapshot plan when the summary has none.
- **Subagent child sessions.** Subagent sessions (`subagent_child`) are auxiliary: they are never board cards or sidebar tasks and are not in the task index. Cards and the Task window read them from the CLI's existing `session/subagents` query for the task's session (no new protocol field, no Host table), which also answers for cold sessions. A card lists up to 3 (title and status, running first) and counts the rest; the Task window lists running ones plus ended ones with "show more" paging. Listing is read-only. A card queries only once it has scrolled near the viewport, never for a draft task, and re-queries when the task's phase or background-work flag changes, or on activity at most once per 10-second bucket; a refresh requested while one is in flight runs after it. A failed query keeps what was shown; the window also says the list could not be loaded.
- **Disconnected** means the remote workspace connection overlay is `disconnected` or `reconnecting`; every card of that workspace gets the overlay, labelled as disconnected.
- **Loading** is shown while there are no tasks and the sessions-index has not delivered its first snapshot.
- **Expanded Task window (Control Centre).** Recap derived from goal, plan and last outcome (no model call), session timeline, child sessions, plan progress, controls (open session, interrupt where an action exists, move when the task has a Linear or Notion link), and the Issues / Sub-Issues section from a `TaskIssueSource`.
- **TaskIssueSource** is an interface. The null source renders an honest empty state. The Linear/Notion source is two-way (owner ruling): moving a card writes the corresponding state back; an illegal move is rejected visibly and nothing is written. Notion write-back sets the linked page's `Status`/`State` property (type `status` or `select`, learned by reading the page) to an option that already exists in the parent database; the custom column mapping applies to Linear only. A task with both kinds of link moves both, and every target is validated before the first write. A move is illegal when the task has no link, the column is `unclassified`, the page has no such property, or the option is not available.

## Kickoff linking

Linked issues are stored on the task (ids/URLs only). Two writers besides the Task window:

- **App control `SetSessionLinkedIssues`.** Lets connectors (e.g. `ultrathink-kickoff`) replace a session's links. Each entry is validated like manual input; one invalid entry rejects the whole call and nothing is written.
- **First prompt.** At task admission, full `linear.app` issue URLs and `notion.so` / `app.notion.com` page URLs in the first user prompt are linked, at most 50 (the app control limit). Bare identifiers (`SPE-1`, `UTF-8`) never link. Only a task whose session and first prompt were both created after the Host's task-index syncer started is linked (age, not first sighting in the sessions index): opening, re-syncing, retrying or editing an older task links nothing, and a session already in the first index snapshot is still linked. It only applies to a task whose links were never set: manual links, including a manual clear, are never overwritten.

A Notion side-peek URL (`?p=<pageId>`) links the peeked page; a database view URL (`?v=`) without `p` links nothing.

## States

Loading, empty board, running, blocked, failed, completed, stale/disconnected, large boards (virtualised columns), tracker unreachable, illegal move. Keyboard column moves, labelled controls, reduced motion, mobile layout (columns become a switcher). DESIGN.md card rules (`bg-card border-card-border`, `rounded-xl`).

## Acceptance

Fixture script asserts column precedence and the stale overlay; CUA scenarios cover loading/empty/large/stale/blocked and opening a task with the null source; no external write occurs before the tracker source is enabled.
