# Claude Manager: design spec

Dec 3, 2026 · @Tom Myers

A local web app that lists every Claude Code session on this machine, live and historical, in one place, ordered from running to most recently active to oldest.

## Goals and non-goals

Goals:

- See all sessions at once: state, directory, branch, title, last activity, tokens and cost where available.
- Update live with no refresh.
- Hide sessions idle longer than a configurable threshold, with a one-click toggle to show them.
- Later: jump into a session, which opens a terminal and resumes it.

Non-goals for v1:

- Replacing Claude Code's own UI or editing transcripts.
- Reading Desktop, VS Code or claude.ai/code session lists (they keep separate stores).
- Remote or multi-machine use. The server binds to localhost only.

## Data sources

No single source has everything. Live state comes from `claude agents --json`; history, titles and token data have to come from the transcripts, whose format is internal and unstable per the [sessions docs](https://code.claude.com/docs/en/sessions.md).

| Source | Gives us | Stability | Notes |
| --- | --- | --- | --- |
| `claude agents --json --all` | `cwd`, `kind`, `startedAt`, `pid`, `status` (busy, waiting, idle), `waitingFor`, `sessionId`, `name`, and for background sessions `id` and `state` | Supported | Only live sessions, plus background sessions that are working, blocked, or (with `--all`) finished. |
| `~/.claude/projects/<project>/<session-id>.jsonl` | Full conversation, tool calls, timestamps, model, usage per request (likely) | Internal | Source of truth for inactive sessions. Path moves with `CLAUDE_CONFIG_DIR`. |
| File mtime and size | Last activity, transcript weight | Stable | Cheapest recency signal. |
| `claude daemon status` | Supervisor reachable, pid, version, worker count | Supported | Health indicator for the background-session side. |
| `~/.claude/jobs/<id>/state.json`, `daemon/roster.json` | Background session state | Not a public interface | Avoid. Use `agents --json`. |
| `/export`, `claude -p --resume <id>` | Rendered transcript, or a model-written summary | Supported | Summaries cost tokens, so run on demand only. |

The join key is `sessionId`: it names the transcript file and appears in `agents --json`. Subagent transcripts live in a `subagents/` folder under the project and should be excluded from the top-level list (or nested under their parent).

Unknowns to verify against your installed version: exactly where token usage sits in each JSONL entry, how the generated title and `/rename` name are recorded, and whether the git branch is stored per entry. The first build step is a spike that dumps a few real transcripts and answers these.

## Session model

One record per `sessionId`, merged from the live and transcript sources. Fields marked "verify" depend on what the JSONL actually contains.

| Field | Source | Notes |
| --- | --- | --- |
| `sessionId`, `projectDir`, `transcriptPath` | Transcript path | Primary key and file location. |
| `cwd` | `agents --json`, else first transcript entry | Decode the slug only as a fallback, since the encoding is lossy. |
| `name`, `title`, `firstPrompt` | `agents --json`, transcript (verify) | Display label order: name, generated title, first prompt. |
| `summary` | Transcript summary entry (verify), else LLM on demand | Cache by transcript hash. |
| `gitBranch`, `worktree` | Transcript (verify), else `git` in `cwd` | Useful for grouping. |
| `liveStatus` | `agents --json` `status` | busy, waiting, idle. Absent when no process. |
| `waitingFor` | `agents --json` | Permission prompt, input needed, sandbox, dialog open. |
| `bgState` | `agents --json` `state` | working, blocked, done, failed, stopped. Background only. |
| `pid`, `kind` | `agents --json` | interactive or background. |
| `startedAt` | `agents --json`, else first entry |  |
| `lastActivityAt` | Transcript mtime or last entry timestamp | Drives ordering and staleness. |
| `messageCount`, `toolCallCount` | Transcript scan | Incremental. |
| `model` | Transcript (verify) | Current model plus every model used; sessions can switch. |
| `tokens` (input, output, cache read, cache write) | Transcript usage fields (verify) | Sum per session, per model. |
| `estCost` | Tokens times a configurable price table | Label as estimate. Subscription plans make it indicative only. |
| `transcriptBytes` | File size | Proxy for resume cost. |
| `parentSessionId` | Transcript (verify) | For `/branch` and `--fork-session`. |
| `pr` | Transcript or `gh` (optional) | Linked pull request. |
| subagents | Transcript subagents folder, Task tool entries (verify) | Running count, plus type, model, status and last activity for each. Not listed as top-level rows. |
| aiStatus (v2) | App database | Cached structured status and its timestamp. Never written to Claude's files. |
| contextTokens, contextPct | Latest request's usage in the transcript (verify) | Input plus cache read plus cache write of the most recent assistant request approximates the live context. Percent needs an effective limit per model, calibrated from observed compactions (see below). |
| compactionCount, lastCompactedAt, tokensSinceCompact | Compaction markers in the transcript (verify) | The docs say a compacted session opens at a "Conversation compacted" row, so a marker exists. Whether it is manual or automatic may not be recorded. |

### Derived status

One badge per row, first match wins:

1. Live, `waiting` → Needs you (show `waitingFor`).
2. Live, `busy` → Working.
3. Live, `idle` → Idle (open).
4. No process, `bgState` is `failed` or `stopped` → Failed or Stopped.
5. No process, last activity within the staleness threshold → Recent.
6. Otherwise → Stale (hidden by default).

The live/closed split is only trustworthy because `agents --json` reports `pid` and `sessionId`. A transcript with no matching live entry is treated as closed.

### Models and subagents

Both have to come from transcripts: `agents --json` has no model field, and per the [agent view docs](https://code.claude.com/docs/en/agent-view.md) subagents and teammates are not listed as separate rows, so the manager has to find them itself.

**Model.** Assistant entries most likely record the model per request (verify in the spike). Show the latest model on the row, collect every distinct model for the hover, and mark rows that differ from your default. A session can switch with `/model` mid-conversation, and a resumed one doesn't always keep its model, per [the model config docs](https://code.claude.com/docs/en/model-config.md#which-model-a-resumed-session-uses).

**Subagents.** Their transcripts sit in a `subagents/` folder under the project, which is why other tooling filters that path out when counting sessions. Detection signals, strongest first:

1. A subagent transcript written to within the last N seconds.
2. A Task or agent tool call in the parent transcript with no matching result yet.
3. A parent note that a background subagent didn't finish (the docs say resumed transcripts record these).

For each session show running, done and failed counts. In the drawer, show one line per subagent: type, model, started, last activity, last tool call.

**Caveats.** This is heuristic until the spike confirms the file layout and entry shapes. A subagent inside one long tool call looks quiet, so label it "probably running" past a generous window instead of claiming certainty. There's no supported CLI for the in-session `/tasks` list, so none of this can be cross-checked from outside.

**Coordinator sessions.** For the long-lived research or coding sessions you describe, add a coordinator marker for sessions that have spawned many subagents or have background work, and let you pin or sort by it. A session whose subagents are all busy while it sits idle is a common shape, so the row status should note "idle, 3 subagents running" rather than plain Idle.

### Context budget and compaction

This is a good fit for the list: it tells you which of your many sessions is about to degrade or has already been squeezed. Inside a session `/context` shows the breakdown, but nothing exposes it from outside, so the manager estimates it from the transcript.

**Measuring it.** The transcript most likely stores the API's usage block for each assistant request (verify). Input tokens plus cache-read plus cache-write on the latest main-thread request is the size of the context that request sent, which is exact to the model's tokenizer. Adding that request's output tokens estimates where the next request starts. Call this "context at last request" and show it as a token count first, with any percentage secondary and labelled as an estimate.

**Where it goes wrong.**

- It lags. Prompts and tool results added since the last request aren't counted until the next one.
- Subagent requests, if logged in the same file, must be excluded, or a small subagent request makes the parent's context look like it shrank.
- Entries can be duplicated or split per content block. Tools that total usage from these files are said to dedupe by message ID, so take the latest request and never a sum (verify).
- The compaction summary call is itself a very large request. Skip it and read the first request after it.
- The denominator is the weak part. The docs say the auto-compact point is configurable (`/autocompact`, the `autoCompactWindow` setting, `CLAUDE_CODE_AUTO_COMPACT_WINDOW`), has per-model defaults, and can be wrong for a gateway or custom model ID. Per-session overrides aren't visible from outside. Community reverse-engineering suggests a fixed buffer below the window, which I'd treat as unverified.
- `/context` also splits usage into categories, and it's the only exact source. I found no external interface for it, so the manager can't match its breakdown.

**Calibrating the percentage.** Instead of trusting a window-size table, learn the threshold from what happens. Each time an automatic compaction is observed (a `PreCompact` hook reporting auto, or the transcript marker), record the context size just before it, and use that per model as the empirical limit. Until a model has been seen compacting, show tokens only (no assumed default), unless Claude Code's own auto-compact window for the model can be read (the per-model table it caches in `~/.claude.json`, found by shape, or an `autoCompactWindow` setting; compaction fires at the window minus 33k), or the session's cost record names a `[1m]` variant. Manual compactions are excluded from the calibration because they happen at arbitrary points.

**Where the limit comes from, and what it can't see.** In priority order: the median of a model's own non-idle auto-compactions; Claude Code's auto-compact window for the model (an `autoCompactWindow` setting, else the per-model table Claude Code caches in `~/.claude.json`, found by shape because its flag name is obfuscated), less the 33k buffer it holds back; a `[1m]` marker in the session's cost record; otherwise unknown, with no percentage. Known gaps:

- The window can also be set per process with `CLAUDE_CODE_AUTO_COMPACT_WINDOW` (and the trigger lowered with `CLAUDE_AUTOCOMPACT_PCT_OVERRIDE`). That lives in the session's environment, which we can't read, so a session launched that way shows the wrong limit until it compacts and is measured.
- The cached table is Anthropic's, changes without notice, and doesn't list every model (Sonnet 4.6 and Opus 4.6 are absent). A model missing from it stays unknown until it compacts. The last value read is not stored, so a model that later drops out of the table goes back to unknown.
- Idle compactions happen at arbitrary sizes and are ignored. A model that only ever compacts while idle gets its limit from the window, not from measurement.
- Percentages are against the compaction point (window minus buffer), so they read a few points higher than `/context`, which divides by the window.

**Compaction.** The [context window docs](https://code.claude.com/docs/en/context-window.md) describe compaction, and the [sessions docs](https://code.claude.com/docs/en/sessions.md) say a compacted session opens at a "Conversation compacted" row, so the transcript contains a marker. From it we can derive:

- Compaction count and time of the last one.
- Tokens used since the last compaction, which is what actually predicts the next one.
- Whether context dropped sharply between two requests, as a fallback signal if the marker isn't parseable.

**What to show.**

- A thin bar in the Context column, with colour steps at configurable thresholds (for example 70% and 85%), and the compaction count beside it.
- In the drawer, a sparkline of context size over the session, with a tick at each compaction.
- A sort and filter by context used, to find the sessions most at risk.

**Alerts.** Add "approaching limit" to the needs-you notifications, off by default, firing once per threshold crossing per session. A long-lived coordinator that has compacted several times is a candidate for a handoff note or a fresh session, so surface that as a quiet hint rather than an alarm.

**Caveats.** The percentage is only as good as the calibrated limit and the usage fields, so show "unknown" when either is missing. A resumed session after a long idle gap can have a cold cache, which changes cost but not context size. The "Resume this conversation?" dialog's estimate is relevant here too: show transcript size next to the resume button.

## Architecture

&#91;embedded content: architecture · 5 server parts, 1 browser\]

Only the indexer and live poller write to the store; the browser talks only to the API, and only the launcher starts processes.

## Live updates

The browser holds one Server-Sent Events connection and receives small patches. SSE is enough because traffic is one-way and it reconnects on its own; WebSocket adds nothing until the app sends commands.

The server merges two feeds into one in-memory store and pushes a patch whenever a record changes:

- **Transcript feed:** a recursive watcher (`chokidar`, or `fs.watch` with a polling fallback) on `~/.claude/projects`. On change, read only the appended bytes of that file, update counters, and set `lastActivityAt`. Debounce to about 250 ms per file.
- **Live feed:** poll `claude agents --json --all` every 2 to 3 seconds. It is the only supported source for `status` and `waitingFor`, so it can't be event-driven. Skip the poll while no browser tab is connected.
- **Startup:** scan all transcripts once, newest first, and stream rows to the UI as they are indexed so the page is usable immediately. Persist the index in SQLite keyed by path, mtime and size, so later starts only parse changed files.
- **Patch format:** `{sessionId, fields changed}`, with a monotonically increasing version so a reconnecting client can ask for everything since version N, or take a full snapshot.

The UI re-sorts on each patch but should not move a row under the cursor: hold position while the pointer is over the list, and show a "N updates" pill to apply the new order.

## UI

A single dense table, grouped and ordered the way you described, with a detail drawer on the right.

### Ordering and grouping

1. Needs you (live, waiting), newest wait first.
2. Working (live, busy).
3. Idle but open (live, idle).
4. Recent (closed, within the threshold), by `lastActivityAt` descending.
5. Stale (hidden unless revealed), same ordering.

A toggle switches to grouping by directory or repository, which is the better view when you have many terminals in a few projects.

### Row columns

| Column | Content |
| --- | --- |
| Status | Badge plus `waitingFor` when set. |
| Label | Name, else title, else first prompt. One line, tooltip for the rest. |
| Directory | Shortened path with the repo name emphasized. Copy button. |
| Branch | Branch and worktree, plus PR number if known. |
| Activity | Relative time ("3m ago"), exact time on hover. |
| Age | Time since `startedAt`. |
| Tokens | Total, with the breakdown on hover. |
| Est. cost | Estimate, marked as such. |
| Size | Transcript size and message count. |
| Kind | Interactive or background, plus pid when live. |
| Model | Current model, with every other model used listed on hover. |
| Subagents | Running count with an activity indicator, for example 3 running, 5 done. Click to expand one line per subagent. |
| Context | Used share of the context window as a small bar with the percent, plus a compaction count, for example 3 compactions. |

Columns are toggleable and the choice persists in local settings.

### Detail drawer

- Full path, session ID (copyable), `claude --resume <id>` command (copyable), transcript path.
- Summary and first prompt, plus the last few messages and the last tool call.
- Token and cost breakdown per model, a small activity sparkline, and files touched if recoverable.
- Actions: copy resume command, open directory, reveal transcript. Resume in a terminal comes later (see the jump-in section).

### Filters and search

- Text search over label, summary, directory and branch. Full-text over transcripts is a later add-on via SQLite FTS.
- Chips: status, directory, branch, model, kind.
- Header strip: counts per status, total tokens today, and supervisor health from `claude daemon status`.
- Tab title and favicon show the count of sessions that need you, so you notice from another tab.

## Hiding stale sessions

A session is stale when it has no live process and its `lastActivityAt` is older than the threshold. Stale sessions are hidden by default and one click reveals them.

- **Threshold:** a setting in the UI, default 7 days, with presets (1 day, 3 days, 7 days, 30 days, never hide) and a custom value. Stored in a local config file so the server and every tab agree.
- **Reveal:** a "Show N stale" row at the bottom of the list, plus a header toggle. Revealed rows keep their ordering and appear below Recent, visually dimmed.
- **Never hide:** anything live, anything waiting on you, and anything pinned, whatever its age.
- **Per-directory overrides (optional):** a long-lived project can keep a longer threshold.
- **Archive vs hide:** hiding is a view filter only. A separate explicit Archive action marks sessions as dismissed in the app's own database without touching Claude's files.
- **Retention reminder:** Claude Code deletes transcripts after `cleanupPeriodDays` (default 30 days). Show the oldest surviving transcript date and warn if the threshold exceeds retention, since those sessions will disappear on their own.

## Jump in and resume

The right action depends on the session's state, and one case is dangerous: the [sessions docs](https://code.claude.com/docs/en/sessions.md) warn that resuming the same session in two terminals at once makes both write to one transcript and can lose messages. So the button must never blindly resume a live interactive session.

| Session state | Action | Mechanism |
| --- | --- | --- |
| Closed (no process) | Resume in a new terminal | Launch a terminal in `cwd` running `claude --resume <sessionId>`. |
| Background, running or stopped | Attach | `claude attach <id>` in a new terminal. A stopped one restarts from its saved conversation. |
| Live interactive, in tmux | Focus the existing pane | Map `pid` to a tmux pane (`tmux list-panes -a -F` with `#{pane_pid}`), then `tmux select-window` and `select-pane`. |
| Live interactive, plain terminal | Show where it is, don't resume | Best effort: find the tty from `pid` and the owning terminal app and raise its window. Otherwise show "open in another terminal" with the tty. |
| Any live session, user insists | Fork | `claude --resume <id> --fork-session` so the original is untouched. |

**opencode exception.** opencode's terminal UI is, by default, a client of one shared background service, and only that service writes the session (verified: the UI process holds no database handle, only connections to the service, and a second UI on the same session shows and can answer the same pending prompt). So a second window on a live opencode session is a second client, not a second writer, and Resume (`cd <cwd> && opencode -s <id>`) is allowed while it's live (`Provider.multiClient`). Fork and Focus aren't offered for opencode. Gap: a UI started with `--standalone` runs a private server the service doesn't know about, so its session shows no live status and Resume can't detect it.

### Launching a terminal from a browser app

A browser can't spawn processes, so the local server does it. Make the launcher pluggable and configured once:

- macOS: Terminal.app or iTerm2 through `osascript`; Ghostty, WezTerm and kitty through their CLIs.
- Linux: `x-terminal-emulator`, `gnome-terminal`, `kitty`, or `wezterm start`.
- Windows and WSL: `wt.exe` with `-d` for the directory.
- A template string such as `open -a iTerm --args ...` for anything else, plus a copy-command fallback that always works.

### Safety rules

- The launch endpoint accepts only a `sessionId`. The server resolves directory and command itself, never from client-supplied strings, and quotes every argument. This closes off shell injection.
- Bind to `127.0.0.1`, require a random token in the URL or a cookie, and reject requests with a foreign `Origin` header. Otherwise any web page you visit could POST to the launcher.
- Pass through the permission mode warning: a resumed session restores its previous mode, and `bypassPermissions` is not restored on terminal resume.

### Open questions for the flow

- Should a click on a live session default to focus, fork, or ask?
- Reuse a terminal tab per project, or always open a new window?
- Do you run inside tmux today? That one answer decides how good focus-existing-terminal can be.
- Should resume pass flags such as `--model` or `--permission-mode`, or accept whatever is restored?

## Other functionality worth considering

Roughly in order of value for someone with many terminals:

1. **Needs-you alerts.** Browser notification, tab-title count and optional sound when a session moves to `waiting`, with the `waitingFor` reason. Probably the single most useful feature with a lot of parallel sessions.
2. **Pin and rename.** Pin sessions to the top, add your own labels and notes, tag by project. Stored in the app's own database, so nothing is written to Claude's files.
3. **Peek without resuming.** Read-only view of the recent conversation, rendered from the transcript, so you can check where a session stands without opening a terminal.
4. **Full-text search** across all transcripts (SQLite FTS5), to answer "which session did I fix that migration in?".
5. **Usage dashboard.** Tokens and estimated cost per day, per project and per model, plus the heaviest sessions. Useful for spotting runaway loops.
6. **Stuck-session detection.** Flag sessions `busy` for an unusually long time with no transcript growth.
7. **Resume-cost warning.** Large transcripts can trigger the "Resume this conversation?" usage dialog, so show transcript size and an estimate before launching.
8. **Duplicate and orphan detection.** Sessions with the same first prompt, forks and branches shown as a tree, transcripts whose directory no longer exists.
9. **Worktree view.** Link sessions to `.claude/worktrees/` and flag leftover worktrees from deleted background sessions.
10. **Bulk actions.** Archive, export (`/export`-style text or Markdown), or delete selected transcripts, with a confirm step and a preview of bytes freed.
11. **Stop and respawn** for background sessions, since `claude stop` and `claude respawn` already exist.
12. **Dispatch.** A prompt box that runs `claude --bg "<prompt>"` in a chosen directory and shows the new row appear live.
13. **Hooks integration.** Install optional `SessionStart`, `SessionEnd` and `Notification` hooks that post to the local server for instant, accurate events instead of polling. This also gives exact end times and the `transcript_path` directly.
14. **Command palette and keyboard navigation** (`/` to search, `j` and `k` to move, `Enter` for the drawer, `r` to resume).
15. **Export snapshot.** One-click JSON or CSV of the current list for reports.

## v2: AI status check

It makes sense as an on-demand v2 feature: a button on a row that returns a short, structured read of what that session is doing. Forking is one way to build it, but probably not the best default.

| Approach | How | Trade-offs |
| --- | --- | --- |
| Ephemeral fork | `claude -p --resume <id> --fork-session --no-session-persistence --output-format json --json-schema <schema>` | Full context. The docs support `-p --resume` for follow-up questions and `--no-session-persistence` for runs that shouldn't write a transcript, but I haven't seen the combination documented, so test it. Resuming loads the whole conversation, so cost scales with transcript size and the prompt cache is likely cold. It sees a snapshot of the transcript, not the live thread, so in-flight work is invisible. |
| Summarize the tail | `claude -p` with a small model, fed the last N messages and the subagent states as text | Cheap, creates nothing to hide, can't disturb the session. Less context than a fork. |
| Ask the live session | Cross-session messaging (see the docs) | The real agent answers with live state, but it interrupts that session, spends its context and quota, and may need approval on the receiving side. Not for v2. |

Suggested design: default to the tail summary, with a "deep check" button that uses the fork for sessions where the tail isn't enough.

### Bounded output

Pass a JSON schema so the result can't wander: `state` (enum: working, waiting on you, blocked, finished, idle), `summary` (max about 200 characters), `currentTask`, `blocker` (nullable), `questionForUser` (nullable), `nextStep`, `subagentNotes`, and `confidence`. Show it in the drawer with a timestamp, cache it until the transcript changes, and keep it clearly separate from the live `status` that comes from `agents --json`.

### Safety

- Always fork, never plain-resume. Resuming without a fork writes into the original transcript. The docs say a forked copy leaves the original unchanged.
- Run the analyzer with tools disabled (`--tools`, `--disallowedTools`) and in plan mode. A transcript is untrusted text, and a forked session inherits tools, so injected instructions in old output shouldn't be able to act.
- Opt in per session or per directory, on demand only, with a daily budget cap and a visible cost counter.

### Keeping analysis runs out of the list

1. Prefer `--no-session-persistence`, so no transcript exists at all.
2. If a run does write a file, capture its session ID from the JSON result and store it in the app's database as `kind = analysis`. The indexer skips those IDs on every scan.
3. Belt and braces: start every analysis prompt with a fixed marker string and exclude any transcript whose first prompt carries it.
4. Claude Code's own picker hides `-p` sessions, but this app reads files directly, so it has to do its own filtering.
5. Count analysis tokens separately ("manager overhead") so they never inflate a project's totals.

## Hooks integration

Hooks turn the manager from a poller into an event consumer. Per the [hooks reference](https://code.claude.com/docs/en/hooks), a hook can be a shell command or an HTTP endpoint, and an HTTP hook receives the event JSON as a POST body. So the local server can expose `POST /hook` and Claude Code reports to it directly, with no polling needed for whatever the hooks cover.

### What each event gives us

Event names below come from the official reference and third-party summaries of it. Confirm the exact set and fields against your installed version in the spike.

| Hook event | Manager gets | Replaces |
| --- | --- | --- |
| `SessionStart` | Session ID, `cwd`, transcript path, how it started (new, resume, clear, compact, fork) | Discovery by scanning |
| `SessionEnd` | Exact end time and reason | Guessing closed from missing process |
| `UserPromptSubmit` and `Stop` | Turn started and turn finished | Inferring busy versus idle from `agents --json` |
| `Notification` | The moment a session needs you, with a message and type | Polling for `waitingFor` |
| `PreCompact` and `PostCompact` | Each compaction, reported as manual or automatic | Parsing markers from the transcript |
| `PreToolUse` and `PostToolUse` | Current and last tool, file paths touched | Reading the transcript tail |
| Tool events from a subagent | The official docs say they carry `agent_id` and `agent_type` | Heuristic subagent detection |

Every event also carries `session_id`, `transcript_path` (which the docs note can lag the current turn), `cwd` and the permission mode. That gives the manager a reliable mapping from session ID to file with no slug decoding at all.

### Rules the receiver must follow

- Never slow or block Claude. Respond immediately with an empty success body, do the work after replying, and treat any timeout as someone else's problem.
- Fail open. If the manager isn't running, the hook must not error or stall the session. HTTP hooks treat non-2xx and timeouts as non-blocking, but a command hook should explicitly exit 0.
- Be quiet by default. `PreToolUse` and `PostToolUse` fire on every tool call, so install lifecycle, notification and compaction hooks by default and make tool events a "live activity" toggle.
- Authenticate. Bind to `127.0.0.1`, put a random token in the URL or a header, and check it, since any local process could otherwise forge events.
- Observe only. The receiver never returns a decision that allows or denies anything.

### Installing

- The app offers "Install hooks", which previews a JSON diff of `~/.claude/settings.json`, backs the file up, and tags its entries so uninstall removes only them. A copy-paste snippet is always available instead.
- Organization policy can restrict this: the docs describe an `allowedHttpHookUrls` allowlist that applies to every settings source, including managed settings. If a localhost URL is refused, fall back to a command hook that runs `curl` against the same endpoint, and say so in the UI.
- Hooks only see sessions that load them. Verify whether already-running sessions pick up a settings change, and keep the watcher and `agents --json` poll as the fallback for those and for sessions that predate the install.
- Show per-session provenance in the drawer ("status from hooks" or "status from polling"), so you know how much to trust each row.

Once hooks are flowing, the poll interval can back off to a slow reconciliation pass, which also fixes the polling cost risk noted earlier.

## Search

With dozens of sessions, "which one was I fixing the flaky migration in?" is the question the list can't answer from titles alone. A local full-text index over transcript content answers it, using SQLite FTS5 in the same database as the session index. There is no extra service to run.

### What gets indexed

| Layer | Content | Default |
| --- | --- | --- |
| 1 | Your prompts, session names and titles, directory, branch | On |
| 2 | Assistant text replies | On |
| 3 | Tool calls: commands run, file paths touched | On, paths and commands only |
| 4 | Tool output (test logs, file contents, diffs) | Off, or truncated to a small cap per result |

Tool output is the bulk of a transcript and mostly noise, so leaving it out keeps the index small and results relevant. A toggle adds it for people who want to search for an error string.

One row per message, with `sessionId`, role, timestamp and text. The watcher already reads appended bytes for token counts, so indexing rides the same pass and stays incremental.

### Using it

- A search box at the top of the list. Results are grouped by session, showing the best matching snippet with highlights and a count of further hits.
- Syntax: plain words, `"exact phrase"`, and filters such as `dir:`, `branch:`, `model:`, `status:`, `after:`, `file:` and `cmd:`. The same filters work as chips.
- Ranking: BM25, with a mild boost for recent and live sessions. Live sessions can never be hidden by the stale threshold when they match.
- Clicking a result opens the drawer scrolled to that message. From there you can copy the resume command or launch it.
- Searching for a path answers "which sessions touched this file?", which is hard to get any other way.

### Later, if it earns its keep

- Local semantic search over summaries and prompts using embeddings, so "the session about rate limiting" works without the word. Opt-in, computed locally.
- Saved searches that act as smart views, such as "waiting on me in repo X".

### Privacy and retention

The index is a second copy of your conversations, so treat it like the transcripts themselves.

- Store it under the app's own directory with owner-only permissions, and never make network calls with its contents.
- Per-directory exclusions, plus optional redaction patterns for things that look like secrets, applied before indexing.
- Retention is the interesting choice. By default, when Claude Code deletes a transcript at its cleanup age, the manager drops its index rows too. An opt-in "keep searchable history" mode keeps the text after the transcript is gone, which makes search a durable memory of past work, at the cost of holding sensitive text longer. Show how much is stored and offer a one-click purge.

## Risks and caveats

| Risk | Why it matters | Mitigation |
| --- | --- | --- |
| Transcript format changes between releases | The docs call the entry format internal. A parser can break on any update. | Isolate parsing in one module, fail soft to mtime, size and first prompt, record the Claude Code version, and add fixture tests from real transcripts. |
| Token data may be missing or partial | Cost and token columns depend on usage fields I haven't confirmed. | Spike first. Show "unknown" rather than zero. Label cost as an estimate. |
| Plain interactive sessions are invisible to agent view | Docs say they appear only once backgrounded. | `agents --json` does list live interactive sessions with `pid`, so verify on your version. Fall back to a process scan for `claude` processes. |
| Large transcripts | Hundreds of MB across many projects can make a cold scan slow. | Incremental index in SQLite, newest first, append-only reads, cap preview sizes. |
| Polling cost | `claude agents --json` spawns a process every few seconds. | Poll only while a tab is open, back off when nothing changes, or replace with hooks. |
| Launching terminals | A local endpoint that runs commands is an attack surface. | Localhost bind, token, Origin check, session-ID-only API (see the jump-in section). |
| Double resume corrupting a transcript | Two writers to one file lose messages. | Never resume a live Claude session. Offer focus or fork. opencode is the exception: its windows are clients of one writer (the background service), except `--standalone` ones, which can't be detected. |
| Privacy | Transcripts contain code, prompts and possibly secrets. | Local only, no telemetry, no external calls. LLM summaries are opt-in and only for sessions you choose. |
| Retention deletes history | Transcripts older than `cleanupPeriodDays` vanish. | Show the retention setting, warn on conflicts, optionally snapshot metadata into the app database. |
| Environment differences | `CLAUDE_CONFIG_DIR`, Windows paths, multiple config dirs. | Make the config root a setting and support several roots. |
| Subagent detection is a guess | No supported way to list a session's subagents from outside it. | Combine file activity and unmatched tool calls, label results "probably running", and confirm layout in the spike. |
| Analysis runs pollute the list or the bill | A fork can create a session file and spends real tokens. | No-persistence flag, ID registry, marker prompt, tools disabled, on-demand only with a budget cap. |

## Build plan

The MVP is phases 0 to 2: a live, read-only list. Phases 3 onward add actions.

1. **Phase 0, spike (half a day).** Dump real transcripts and `agents --json` output. Confirm where tokens, model, title, branch, parent session and subagent transcripts live, and whether live interactive sessions appear. Gate: every column in the session model is marked available or dropped.
2. **Phase 1, read-only list.** Node or Go server, transcript scanner, SQLite index, `agents --json` poller, REST snapshot, simple table in the browser. Gate: all sessions listed in the right order, correct on a cold start.
3. **Phase 2, live and polished.** File watcher, SSE patches, status badges, staleness threshold and reveal, search and filters, detail drawer. Gate: no manual refresh needed during a normal day.
4. **Phase 3, notifications and pins.** Needs-you alerts, tab title count, pin, rename, notes, the hooks receiver and installer, and full-text search.
5. **Phase 4, jump in.** Pluggable terminal launcher, resume and attach, tmux focus, fork option, localhost token and Origin checks.
6. **Phase 5, insight.** Usage dashboard, bulk archive and export.

Phase 6 (v2) is the AI status check from the section above. It needs the phase 0 findings on `--no-session-persistence` with `--resume --fork-session` before any design work.

Suggested stack: a small TypeScript server (Fastify or Hono) with `better-sqlite3` and `chokidar`, serving a static client (Preact or Svelte, no heavy framework). A single Go binary with an embedded UI is a good alternative if you want zero-install distribution. Either way the server is one process on `127.0.0.1`.
