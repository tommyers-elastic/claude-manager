# Claude Manager

A local dashboard of every Claude Code session on this machine, live and historical, ordered from "needs you" to oldest. Design: [docs/spec.md](docs/spec.md). What the transcripts actually contain: [docs/spike.md](docs/spike.md).

## Requirements

**macOS only.** It's built and tested on macOS, and the launch actions (Resume, Fork, Focus) drive iTerm2 or Terminal.app through AppleScript. Other platforms aren't supported. You also need Node 22.18+ and the `claude` CLI on `PATH`.

## Run

```sh
pnpm install
pnpm start          # builds the client, starts on http://127.0.0.1:4777 and opens the browser
```

The first start prints a URL with a one-time token; opening it sets a cookie, so later visits to `http://127.0.0.1:4777` just work.

| Env var | Default | |
| --- | --- | --- |
| `CLAUDE_MANAGER_PORT` | `4777` | Hook URLs include the port: reinstall hooks if you change it. |
| `CLAUDE_MANAGER_DIR` | `~/.claude-manager` | App data: index, token, config, backups. Owner-only. |
| `CLAUDE_CONFIG_DIR` | `~/.claude` | Claude Code's config root(s), `:`-separated. |

`pnpm test` runs the tests for the tricky parts (usage de-duplication, partial lines, cost composition, rate learning, hook installer round trip, incremental indexing). `pnpm typecheck` checks both halves.

## Where the data comes from

- **Live status**: `claude agents --json --all`, polled every 2.5 s while a tab is open (never otherwise), plus instantly on hook events.
- **Everything else**: transcripts under `~/.claude/projects`, read incrementally (only appended bytes) and cached in SQLite.
- **Costs**: Claude Code records its own cost at each session exit (`cost-state`). That number is shown as-is (`$`). Tokens after it are priced with rates *learned from those records* (`~$`); seed prices in `config.json` are only a fallback for models never seen. A model with no rate shows `≥$` (lower bound).
- **Usage** (the Usage tab): tokens and cost per day, model, project and session. Claude Code records cost per session, not per day, so each session's days are priced with the learned rates and scaled to add up to the cost on its row. That row cost also covers requests the transcript never logs, such as compaction summaries and titles. Token counts are what the transcripts show, so they run slightly under Claude Code's own.
- **Worktrees** (the Worktrees tab): `git worktree list` for every repository a session ran in, plus `git status` per worktree (about 2 s each in a large repo, so a few run at a time). Sessions start in the main checkout and agents manage worktrees, so a session counts as using a worktree if it or its subagents read or edited files there; shell-only use isn't seen. A linked worktree with no such session within the stale threshold is marked stale. Git runs with `GIT_OPTIONAL_LOCKS=0` and fsmonitor off, so it neither rewrites the index nor runs anything from a repository's config. The app never removes a worktree: it copies the `git worktree remove` command for you, which git refuses while there are uncommitted changes.
- **Context %**: latest request's input + cache tokens, against a per-model limit learned from automatic compactions. Idle compactions don't count. Until a model has been seen auto-compacting, the limit is assumed (shown with `?`).

## Safety

- Read-only on Claude's files. The one exception is **Settings → Hooks**, which shows a diff, backs up `~/.claude/settings.json` to `~/.claude-manager/backups/`, appends its own HTTP hook entries next to yours, and verifies the result. Uninstall removes only its entries (identified by URL).
- Hooks are observe-only: an empty 200 response, a 3 s timeout, and they fail open if the app isn't running.
- Server binds to `127.0.0.1`, checks `Host` (DNS rebinding), needs the token cookie, and refuses cross-origin or non-JSON writes. Strict CSP. The hook endpoint has its own token, which can do nothing but post events.
- Launch actions accept only a session id and an action. The server resolves the directory and command itself, quotes everything, and passes it to AppleScript as an argument. A session that is open elsewhere is never resumed: you get Focus or Fork (`--fork-session`). Focus selects the session's tmux pane if it is in tmux, then raises the iTerm2 or Terminal tab by tty.
- Pins, labels, notes and archive (one at a time or in bulk) live in the app database, never in Claude's files. Hiding stale sessions is a view filter. Nothing deletes transcripts.
- Search text and Markdown exports are redacted for things that look like credentials (API keys, tokens, private keys, `user:pass`). This is pattern-based and best effort, so read an export before you share it. Search text is dropped when Claude Code deletes the transcript.
- List exports (CSV/JSON) are built in the browser; CSV cells that a spreadsheet would run as formulas are prefixed with `'`.

## License

[MIT](LICENSE)
