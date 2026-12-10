<p align="center">
<img src="docs/logo.svg" alt="Claude Manager" width="128">
</p>

<h1 align="center">Claude Manager</h1>

A local dashboard for every Claude Code session on your machine: what's running, what's waiting on you, what it's costing, and how full each context window is. Pick any session back up with one click. [opencode](https://opencode.ai) sessions show up too, in the same list.

![Sessions grouped by what needs attention](docs/screenshots/list.png)

## What it does

**See everything at a glance**
- Sessions grouped as **Needs you**, **Working**, **Idle** and **Recent**, updating live while a tab is open.
- A **context sparkline** per session on top of a gauge showing how full the window is. Each drop is a compaction, and the line turns amber then red as it nears the limit.
- Model, subagent count, cost and last activity per row, plus branch, worktree and PR chips.

**Find and organise**
- Full-text search across your transcripts, filters by status, project, model and time, and a sidebar with a count per status.
- Pin, label, add notes, and archive sessions (individually or in bulk). These live in the app's own database and never touch Claude's files.
- Export a session as Markdown, or the list as CSV/JSON.

**Dig into one session**

<p align="center">
<img src="docs/screenshots/flyout.png" alt="Session flyout" width="400">
</p>

- A flyout with tabs for **Overview** (what Claude last said, pull requests, first prompt), **Activity** (the conversation, tool calls grouped), **Subagents**, **Files** and **Details** (context chart with compactions and token and cost breakdown).
- **Resume** or **Fork** a session in iTerm2 or Terminal.app, or **Focus** the terminal it's already running in.

**Pull requests**
- Every PR a session opened or linked, shown on the row and in the flyout.
- If the [GitHub CLI](https://cli.github.com) is installed and signed in (`gh auth login`), PRs also show their title and whether they're open, draft, merged or closed. Without it you just get the plain links. It never asks you to sign in and fails silently.

**Cost and usage**
- Cost per session, and a Usage view with tokens and estimated spend per day, model, project and session.
- Prices are learned from Claude Code's own cost records, so nothing is hard-coded and new models just work.

**Worktrees**
- Every git worktree your sessions have used, with branch, dirty state and which sessions touched it. Stale ones are flagged, and "Copy remove" gives you the `git worktree remove` command to run yourself.

**Notifications**
- Optional browser notifications when a session needs you or its context passes a threshold.

**opencode**
- opencode sessions sit in the same list with a small `opencode` tag, and a Tool filter appears once you have both kinds.
- What works: live status (including **Needs you** for permission prompts and questions), cost, tokens and context gauge, child sessions as subagents, Resume, and the Usage view. Cost is opencode's own per-request figure, not an estimate.
- What doesn't yet: Fork, Focus, the transcript in the flyout (Activity, Reveal transcript, Markdown export) and full-text search. The search box still filters opencode sessions by title, summary, first prompt, directory, branch and id, and a search with only `dir:`, `branch:` or `model:` filters lists them too.

Light and dark themes follow your system.

## Requirements

- **macOS only.** Resume, Fork and Focus drive iTerm2 or Terminal.app through AppleScript. Other platforms aren't supported.
- Node 22.18+
- The `claude` CLI on your `PATH` for Claude Code sessions, and/or [opencode](https://opencode.ai) for opencode sessions (its background service for live status)
- Optional: the `gh` CLI, signed in, for richer PR details

## Run

```sh
pnpm install
pnpm start          # builds the client, serves http://127.0.0.1:4777 and opens it
```

The first start prints a URL with a one-time token. Opening it sets a cookie, so later visits to `http://127.0.0.1:4777` just work.

| Env var | Default | |
| --- | --- | --- |
| `CLAUDE_MANAGER_PORT` | `4777` | Hook URLs include the port, so reinstall hooks if you change it. |
| `CLAUDE_MANAGER_DIR` | `~/.claude-manager` | App data: index, token, config, backups. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's config root(s), `:`-separated. |
| `OPENCODE_DATA_DIR` | `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` | Where opencode keeps `opencode.db`, read (read-only) for opencode sessions. |
| `CLAUDE_MANAGER_OPENCODE_BIN` | `opencode` on `PATH`, else `~/.opencode/bin/opencode` | The opencode binary used for live status and in resume commands. Set it empty to turn opencode live status off. |

`pnpm test` runs the tests, `pnpm typecheck` checks both halves.

## Safety

- **Read-only on Claude's files.** The one exception is the optional **Settings → Hooks** install, which shows a diff, backs up your `settings.json` first, and adds only its own entries (uninstall removes only those). The hooks are observe-only and fail open.
- **Read-only on opencode's files.** Its database is opened read-only and query-only: no data is ever written, migrated or checkpointed. SQLite's reader protocol for a WAL database still uses its `-wal`/`-shm` side files and may create them if opencode isn't running; they hold no data from this app.
- **opencode live status** comes from its background service, read through `opencode api` with GET requests only. If the service isn't running, opencode sessions just show no live status: this app checks `opencode service status` first and never starts it.
- **Local only.** It binds to `127.0.0.1`, needs a token cookie, checks the `Host` header, refuses cross-origin writes, and sends a strict CSP.
- **Nothing is deleted.** It never removes transcripts or worktrees.
- **Careful launching.** Actions take only a session id; the server works out the directory and command itself. A Claude session that's open elsewhere is never resumed in a second place: you get Focus or Fork. opencode windows are clients of its one background service, which alone writes the session, so a live opencode session can be opened in another window (Fork and Focus aren't offered for opencode). An opencode window started with `--standalone` runs its own private server that the service doesn't know about, so Resume can't tell that session is open.
- Search text and Markdown exports are redacted for things that look like credentials. That's best effort, so read an export before sharing it.

## Design notes

For the curious: [docs/spec.md](docs/spec.md) and [docs/spike.md](docs/spike.md).

## License

[MIT](LICENSE)

An unofficial tool, not affiliated with or endorsed by Anthropic. The Claude symbol in the logo is from [Wikimedia Commons](https://commons.wikimedia.org/wiki/File:Claude_AI_symbol.svg) (CC0) and remains Anthropic's trademark.
