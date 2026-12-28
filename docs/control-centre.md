# Control Centre (agentic Kanban board)

The Control Centre is a `board` main view next to Chat, Automations and the Plugin Marketplace. It is reachable from the sidebar ("Control Centre") and shows one card per task/session with columns derived from live session state. Specification: `specs/agentic-kanban-board.md`.

## Columns

Columns are a pure derivation (`packages/shared/src/board/deriveBoardColumns.ts`) over the session summary already shown in the sidebar; the board adds no task cache and no Host table. Precedence, top to bottom:

| Column       | When                                                             |
| ------------ | ---------------------------------------------------------------- |
| Failed       | session phase `error`, or a failed goal                          |
| Blocked      | a pending interaction waiting on the user                        |
| Running      | phase `running` / `prewarming`, background work, or compact work |
| Done         | `completedSuccess` / `completedInterrupted`                      |
| Backlog      | draft session with no turn yet                                   |
| Unclassified | anything else; the column is hidden while empty                  |

A card whose session is disconnected or running without activity for 15 minutes (or its own last-activity age when idle) gets a "No recent activity" marker; the marker never changes the column. Below `md` the columns collapse into a switcher.

## Cards

A card shows the task title, a status label, the last assistant reply preview, plan progress, the last activity time, the goal status and token usage when the task has a goal (`task.target`), and the number of sub-sessions forked from the task (`forkedFromTaskId`). Preview and plan progress appear only when the session reports them. Off-screen cards use `content-visibility: auto`.

A card can be dragged onto another column, or moved to the adjacent visible column with `Alt+←` / `Alt+→`. Both run the [write-back](#moving-a-card-write-back) below: they change the linked tracker items, not the session, so the card's column still follows the session state.

## Task window

Selecting a card opens the Task window:

- **Recap** derived from task metadata (no model call): last activity, start time, what it is waiting on (pending interaction), model, goal objective/status/tokens.
- **Sessions**: this task's session and the child sessions forked from it; each row opens the session in the chat view, and a running session can be interrupted from its row.
- **Timeline**: the latest 50 messages of the task's session (time, role, tool count, interrupted marker, text cut at 240 characters), derived from the persisted messages with Retry on a read failure.
- **Issues and sub-issues**: see below.

## Linked issues

A task can carry `linkedIssues` (stored in the task's `meta_json`; no schema migration): `{ source: "linear" | "notion", id, identifier?, url? }`. Links are added by hand in the Task window ("Linear issue" accepts `SPE-12345` or a `linear.app` issue URL; "Notion page" accepts a `notion.so` / `notion.site` / `app.notion.com` URL or a page id) and are removed there too. Dedupe is on `source` + `id`.

## Tracker sources (read)

The Task window asks a `TaskIssueSource` for the task's issues (`packages/ui/src/board/taskIssueSource.ts`). `BoardPage` provides a composite Linear + Notion source:

- **Linear** (`linearIssueSource.ts`): Linear GraphQL, `issue(id)` plus two levels of `children`, mapped into the issue tree.
- **Notion** (`notionIssueSource.ts`): `GET /v1/pages/{id}` for title/state and `GET /v1/blocks/{id}/children` where `child_page` blocks become sub-issues.

No request is made when the task has no link for that tracker. The credentials live in the existing `ICredentialService` under `integration:linear:apiKey` (Linear personal API key) and `integration:notion:token` (Notion integration token). When a linked tracker has no saved credential the Task window shows a small form, saves the value to the credential service and retries; missing credentials never appear in logs or error messages. A missing credential shows as "not configured"; any other failure shows an error with Retry.

When issues load, the Task window lists them grouped by state ("Status by phase") and as a tree; that grouping is the GSD phase mirror.

## Moving a card (write-back)

Dropping a card on a column, pressing `Alt+←` / `Alt+→` on it, or using the Move control in the Task window, moves the task's linked Linear issues and Notion pages to the column's state:

| Column  | Linear workflow state | Notion status / select option |
| ------- | --------------------- | ----------------------------- |
| Failed  | Canceled              | Canceled or Cancelled         |
| Blocked | Blocked               | Blocked                       |
| Running | In Progress           | In Progress                   |
| Done    | Done                  | Done                          |
| Backlog | Backlog               | Backlog or Not started        |

For Notion, the page's `Status` or `State` property (type `status` or `select`) is updated, using an option that already exists in the parent database (matched ignoring case). The Linear state names can be changed per workspace in the Task window; that mapping does not apply to Notion.

`unclassified` has no state. Every linked target is validated before anything is written: no linked issue or page, an unmappable column, a Linear team without the named state, or a Notion page without a `Status`/`State` property or matching option is rejected with a visible message and nothing is written. Without the needed credential nothing is sent. If a later write fails after an earlier one landed, the move is reported as partial.

## Linking issues

Besides the Task window, two writers set a task's links, which decide what a drag or Move writes:

- **App control `SetSessionLinkedIssues`** replaces a session's links (at most 50). One invalid entry rejects the whole call.
- **First prompt.** When a task starts, full Linear issue URLs and Notion page URLs in its first prompt are linked (at most 50). Bare identifiers are ignored, older tasks are not linked when opened, and links you set or cleared yourself are never overwritten.

For a Notion side-peek URL the page in `?p=` is linked; a database view URL without it is not linked.
