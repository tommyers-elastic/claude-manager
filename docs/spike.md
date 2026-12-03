# Phase 0 spike: findings

Checked against Claude Code 2.1.336 on macOS, 210 transcripts (368 MB), Dec 3, 2026. Every column in the spec's session model is now marked available, derived, or dropped.

## `claude agents --json --all`

- Lists live **interactive** sessions too, with `pid`, `cwd`, `kind`, `startedAt` (epoch ms), `sessionId`, `name`, `status` (busy, waiting, idle). Background sessions add `id` and `state`.
- `name` is auto-generated (for example `kibana-40`), so it ranks below real titles in the label.
- Running it does **not** start the daemon (`claude daemon status` stayed "not running"), so polling has no side effects.

## Transcript layout

```
~/.claude/projects/<slug>/<sessionId>.jsonl        main transcript
~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.jsonl
~/.claude/projects/<slug>/<sessionId>/subagents/agent-<agentId>.meta.json
~/.claude/projects/<slug>/<sessionId>/tool-results/   large tool outputs
~/.claude/projects/<slug>/memory/                   auto-memory, not sessions
```

- Every entry in a main file carries the file's `sessionId`; there are no sidechain entries in main files. Subagents live only in their own files (`isSidechain: true`, `agentId`).
- No parse failures across 21k entries; still parse line by line and skip bad lines, since a live file can end mid-line.

## Where each field lives

| Field | Source |
| --- | --- |
| cwd, gitBranch, version, entrypoint | Every user/assistant/system entry. Take the latest. `gitBranch` is `HEAD` when detached. |
| Background marker | `sessionKind: "bg"` on entries |
| Label | `custom-title.customTitle` (/rename) > `agent-name.agentName` > `ai-title.aiTitle` (latest wins, rewritten often) > first human prompt > live `name` |
| First prompt | First `user` entry with string content, not `isMeta`, `origin.kind` human or absent, not starting with `<command-`, `<local-command-`, `<bash-`, `<task-notification>` |
| Last prompt | `last-prompt.lastPrompt` |
| Summary | `system` subtype `away_summary`, `content` (latest) |
| Model | `assistant.message.model` per request; skip `<synthetic>` |
| Tokens | `assistant.message.usage`: `input_tokens`, `output_tokens`, `cache_read_input_tokens`, `cache_creation_input_tokens`, `cache_creation.ephemeral_5m/1h_input_tokens`. **Repeated per content block under the same `message.id` with identical usage: dedupe by `message.id`.** |
| Context at last request | input + cache read + cache creation of the latest deduped main-file request |
| Compaction | `system` subtype `compact_boundary`, with `compactMetadata.trigger` (auto/manual), `preTokens`, `postTokens`. `preTokens` of auto compactions calibrates the per-model limit. |
| Cost | `cost-state` entry, written at session exit: `totalCostUSD` and `modelUsage[model]` with token totals and `costUSD`. Includes subagents. |
| PR | `pr-link`: `prNumber`, `prUrl`, `prRepository` |
| Lineage | `continued-in.continuedInSessionId` (old → new). No fork/parent key found. |
| Permission mode | `permission-mode.permissionMode` (latest) |
| Messages / tool calls | Count human prompts and deduped assistant messages; count `tool_use` blocks |
| Subagents | `meta.json`: `agentType`, `description`, `model`, `toolUseId`, `finished`, `stoppedByUser`. File mtime gives last activity. `finished` missing + recent mtime → running. |

## Pricing

Never hard-coded. `cost-state.modelUsage` gives per-model token totals and cost, so rates can be learned. Checked against real data: cost = input × p + output × o + cache read × r + 5m write × 1.25p + 1h write × 2p reproduces Claude Code's `costUSD` exactly for Opus 5.5, Sonnet 5.5, Fable 5.2 and Haiku 5.5. Web search adds a per-request charge. Seed prices live in the app config only as a fallback.

## Hooks on this machine

`~/.claude/settings.json` already has command hooks (iTerm2 status script) on ten events. Our installer must append tagged entries and never replace existing ones. No managed settings file, so `allowedHttpHookUrls` is not restricting anything here.

## Dropped or deferred

- `/context` category breakdown: no external source.
- Files touched: available from `tool_use` inputs (`file_path`) and `file-history-snapshot`; shown in the drawer, not as a column.
