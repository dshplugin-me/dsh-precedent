<div align="center">

# dsh-precedent

**Your agent forgets. Your log doesn't.**

English | [简体中文](README.zh.md)

[![Status](https://img.shields.io/badge/status-design%20freeze-F59E0B)](#roadmap)
[![License](https://img.shields.io/badge/license-BSD--3--Clause-22C55E)](LICENSE)
[![Node](https://img.shields.io/badge/node-%E2%89%A522-16A34A)](package.json)
[![Platform](https://img.shields.io/badge/DSH-web%20%7C%20headless-0F172A)](https://github.com/deepseek-ai/deepseek-harness)
[![Index](https://img.shields.io/badge/index-none%20required-0891B2)](#why-there-is-no-index)
[![Indexed on dshplugin.me](https://dshplugin.me/badge.svg)](https://dshplugin.me)

</div>

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that reads the session log DSH already writes and hands the agent a short, **cited** ledger of what has actually worked in this workspace — the commands that succeed, the ones that reliably fail, and the corrections you already gave.

No capture step. No index to build. No model to download. It works on sessions recorded **before** you installed it.

## The problem

Every new session, your agent starts from zero in a codebase it has already worked in for weeks.

It runs `npm test` in a Bun repo. Again. It re-greps the same three files to find where routes live. Again. It hits the same build error you already walked it past on Tuesday, and you type the same correction you have now typed four times.

None of this is a memory problem in the usual sense. **The information was never lost** — DSH appends every message, tool call, tool result, and failure to a durable log on disk. What's missing is anything that reads it back.

Two things quietly widen the gap:

1. **Compaction rewrites the model's context, not the log.** When a long session compacts, the model loses the detail; the raw events stay on disk, marked `shadowed`. The agent cannot see them anymore. The file still can.
2. **Out of the box, DSH's own content search is off.** The shipped `web` profile mounts `session-query-sqlite` with `openAt: never`, so full-text search calls fail with `SESSION_QUERY_SEARCH_DISABLED` and the sidebar matches session *titles* only. Months of transcripts sit on disk, unsearchable, by default.

## What it does

**Reads** — walks this workspace's sessions through `ctx.sessionQuery` exact reads, pairs every `tool/call` with its `tool/result`, and keeps the outcome.

**Distills** — aggregates that into a ledger: command → runs, failures, last success, and the repair (the variant that succeeded right after a failure in the same session). This step is arithmetic, not summarization. **No LLM in the extraction path, so it cannot hallucinate a precedent.**

**Serves** — injects the top entries as one compact, prefix-stable system-prompt section, and checks pending tool calls against the ledger before they run.

Every line carries a citation back to the exact `session:seq` that produced it, so you can always ask "says who?" and get an answer.

## Example

> Illustrative — the interfaces are frozen, `v0.1.0` is not published yet. See [Roadmap](#roadmap).

```
$ dsh --profile web
```

The agent's system prompt gains one section:

```markdown
## Precedent for /Users/thor/Github/acme-api

Verified in this workspace (12 sessions, 2026-06-02 → 2026-08-15):

- `bun test`            18 runs, 0 failed        — last ok 2026-08-15
- `bun run build`        9 runs, 0 failed        — last ok 2026-08-14
- `npm test`             0 runs, 4 failed        — repaired by `bun test`  [s/7f3a:212]
- `docker compose up`    3 runs, 3 failed  ENOENT — no known repair        [s/91bc:88]

Corrections on record:
- Use `bun`, never `npm`, in this repo.                                    [s/7f3a:215]
- Migrations run before seeds, not after.                                  [s/2d10:431]
```

And when the model tries the known-bad path anyway:

```
▸ bash  npm test
  ⚠ precedent: failed 4/4 times here; `bun test` succeeded immediately after,
    3 sessions ago (s/7f3a:212). Proceeding — set intercept: ask to be prompted.
```

## Install

> `v0.1.0` is not tagged yet, so the command below will not resolve today. It is the exact form that will work at release — [watch the repo](https://github.com/dshplugin-me/dsh-precedent/subscription) rather than installing from an unpinned `main`.

```sh
dsh plugin --profile web add 'github:dshplugin-me/dsh-precedent#v0.1.0'
```

No global `dsh` on PATH? Use `npx -y @deepseek-ai/dsh plugin --profile web add …`. Running dsh from a source checkout? Use `pnpm dsh plugin …` from the checkout root. Replace `web` with whichever profile you actually launch.

Pinning the version is deliberate: an unpinned git install resolves to whatever `main` points at right now, so a later push silently changes what is mounted in your profile. A commit sha (`#<sha>`) works too, and not even a maintainer can move that.

Pure JavaScript, no build step, no native module, no `allowBuilds` prompt.

Verify before launching:

```sh
dsh --profile web --dump-config   # look for the "# == dsh-precedent" layer
dsh --profile web
```

Remove with `dsh plugin --profile web remove dsh-precedent`, which takes the patch layer and the dependency together.

## How it works

```mermaid
flowchart LR
  log[("Session log<br/>~/.dsh · JSONL")]
  sq["ctx.sessionQuery<br/>exact reads"]
  led["Ledger<br/>pure aggregation"]
  sp["ctx.systemPrompt<br/>.section()"]
  pre["tools/pre-execute<br/>waterfall"]
  cmd["ctx.commands<br/>/precedent"]
  model(["Model"])
  you(["You"])

  log --> sq --> led
  led --> sp --> model
  led --> pre --> model
  led --> cmd --> you
```

### The seams it uses

| Harness surface | Used for | Notes |
|---|---|---|
| `ctx.sessionQuery.filterSessions` | Select this workspace's sessions | Filtered by `cwd`, same conservative scope the official tool uses |
| `ctx.sessionQuery.listEvents` | Cheap seq/type/time/surface scan | Lightweight records; no payloads read yet |
| `ctx.sessionQuery.readEvent` | Pull `tool/call` args and `tool/result` error | `tool/result` carries a machine-readable `error: { name, code }` |
| `ctx.sessionQuery.filterEvents` | Literal text scan for corrections | Provider-independent — works with full-text search disabled |
| `ctx.systemPrompt.section` | Inject the ledger | One section, stable ordering, disposer-owned |
| `tools/pre-execute` | Advisory note on a known-bad call | Reorderable allow/deny/ask waterfall |
| `ctx.tools.guard` | Hard block in `intercept: deny` | Monotonic — a guard can deny, never force-allow |
| `ctx.commands.register` | `/precedent` | Human surface, never sent to the model |

### Why there is no index

`ctx.sessionQuery` splits into two halves. Full-text search (`searchSessions`, `searchEvents`) needs a provider and is **off in the shipped profile**. Everything else — `listSessions`, `filterSessions`, `listEvents`, `readEvent`, `filterEvents`, lineage and event traces — is backend-independent concrete behavior that works whether or not a search backend is open.

dsh-precedent uses only the second half. That is the whole reason it needs no index, no embedding model, and no warm-up: it reads the log the way the harness itself reads it for resume and export.

The cost is honest and bounded: a ledger rebuild is a linear pass over this workspace's logs, done once at startup and then incrementally as sessions append.

### Why the extraction has no LLM in it

A command either exited non-zero or it didn't. `tool/result.error` records which. Pairing it to its `tool/call` by `callId` and counting is arithmetic — deterministic, reproducible, and impossible to hallucinate.

The one place judgment is genuinely required is deciding whether a user correction is a durable convention ("use bun, never npm") or one-off steering ("no, the other file"). That step is opt-in, clearly labeled in the output, and every extracted correction is quoted with a citation so you can overrule it. The command ledger never depends on it.

## Configuration

```yaml
- id: precedent
  name: dsh-precedent
  config:
    scope: workspace      # workspace (exact cwd) | session
    maxEntries: 40        # ledger lines injected per session
    minRuns: 2            # ignore commands seen only once
    intercept: warn       # off | warn | ask | deny
    corrections: true     # mine user corrections (the LLM-assisted half)
    lookbackDays: 90      # ignore sessions older than this
```

| Key | Default | Meaning |
|---|---|---|
| `scope` | `workspace` | Which sessions to mine. `workspace` matches on exact `cwd` string equality, the same conservative rule DSH's own cross-session authorization uses — a symlinked path is a different workspace |
| `maxEntries` | `40` | Hard cap on injected ledger lines, so the section stays a fixed, small token cost |
| `minRuns` | `2` | A command seen once is an anecdote, not a precedent |
| `intercept` | `warn` | `off` injects only; `warn` annotates; `ask` routes through the approval seam; `deny` hard-blocks via a tool guard |
| `corrections` | `true` | Set `false` to keep the ledger purely arithmetic |
| `lookbackDays` | `90` | A convention from six months ago may no longer be true |

## Commands

| Command | What it does |
|---|---|
| `/precedent` | Show the current ledger with citations |
| `/precedent why <entry>` | Open the exact events behind one entry |
| `/precedent forget <entry>` | Suppress an entry permanently |
| `/precedent pin <text>` | Add a hand-written line the ledger cannot evict |
| `/precedent rebuild` | Force a full re-scan |

Everything the plugin would inject is visible and editable before it reaches the model. A memory you cannot audit is a memory you cannot trust.

## What it is not

- **Not a search tool.** It does not answer "what did we discuss in June". It answers "what already works here", before you ask. If you want verbatim transcript retrieval, use a recall plugin — they compose fine.
- **Not a note-taker.** Nothing asks you to write memories. There is no capture step to forget to run.
- **Not context stuffing.** The injected section is capped and prefix-stable, so it costs a fixed small number of tokens and does not invalidate the KV cache between turns.
- **Not a replacement for `AGENTS.md`.** Hand-written intent still wins. Precedent covers the part nobody keeps up to date: what actually happened.
- **Not cross-workspace.** By design. See below.

## Privacy and safety

- **Everything stays local.** The plugin reads files under your DSH home and writes its ledger next to them. No network calls, no telemetry, no upload path in the code.
- **Workspace-scoped.** Sessions are selected by exact `cwd` equality, mirroring the boundary DSH's own `tool-session-query` enforces. Another project's log is not read, even on the same machine.
- **Secrets are dropped, not stored.** Command strings routinely contain tokens (`curl -H "Authorization: …"`, `DEPLOY_KEY=… ./ship`). Ledger entries are matched against secret-shaped patterns and the whole entry is discarded — not masked, discarded — before anything is written or injected.
- **Auditable by construction.** `/precedent` shows exactly what will be injected, and `/precedent why` shows the events it came from.

## How it compares

| | Verbatim search plugins | Note-taking memory plugins | `AGENTS.md` editors | **dsh-precedent** |
|---|---|---|---|---|
| Works on pre-install history | Yes, after indexing | No — starts empty | No | **Yes, immediately** |
| Needs an index or model | Usually | No | No | **No** |
| Acts before you ask | No | Sometimes | Yes | **Yes** |
| Sources are citable | Yes | Rarely | N/A | **Always** |
| Can hallucinate an entry | No | Yes | N/A | **Not in the ledger path** |
| Answers "what did we discuss" | **Yes** | Partly | No | No |

Different jobs. A recall plugin is a search box; precedent is a track record. Running both is reasonable.

## Roadmap

- [ ] `v0.1.0` — command ledger, system-prompt injection, `/precedent`
- [ ] `v0.2.0` — `tools/pre-execute` advisory, `intercept: ask | deny`
- [ ] `v0.3.0` — correction mining with citations, `/precedent pin`
- [ ] `v0.4.0` — incremental rebuild on session append instead of at startup
- [ ] Later — export the ledger as an `AGENTS.md` draft for human review

Interfaces above are frozen against `deepseek-ai/deepseek-harness@47f943859bef` (read 2026-08-16). Anything that changes upstream will be noted here rather than silently adjusted.

## Contributing

Issues and PRs welcome. Useful contributions, roughly in order of value:

1. **A precedent your agent should have caught and didn't.** Paste the situation (no logs needed). Missed patterns are the roadmap.
2. **Extraction rules for a toolchain we get wrong.** Command normalization is heuristic; every ecosystem has its own shape.
3. **Secret-shaped patterns we fail to drop.** Treat these as security reports — open an issue and we will fix before discussing.

## License

[BSD-3-Clause](LICENSE).

---

<div align="center">

Part of [dshplugin.me](https://dshplugin.me) · sibling project: [dsh-plugin-radar](https://github.com/dshplugin-me/dsh-plugin-radar)

</div>
