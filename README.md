# session-grep

Grep across local AI coding-session transcripts (Claude Code, Codex, OpenCode, Pi) with **bounded
message context** — built for agents answering questions about past sessions.

Session history is a knowledge base — decisions, incidents, rules, dead ends — but
the transcripts are hostile to search: conversational text is under 2% of bytes; the
rest is tool output, thinking blocks, and base64. Raw grep returns whole JSONL records
(10-100KB each); loading transcripts wholesale blows up context windows. session-grep
parses records into messages, matches against conversation (not tool echoes), and
returns ranked hits with a hard output budget.

## Install

```bash
npx skills add lhotwll217/session-grep                        # vendor the skill into your repo
node skills/session-grep/session-grep.mjs --self-test         # verify: built-in assertions
```

Needs Node ≥ 20 and ripgrep. OpenCode support also uses the `sqlite3` CLI to read its
local database. The skill is the [skills/session-grep/](skills/session-grep/) folder
(SKILL.md + script + adapters) — installable via `npx skills add`, or copy it into any
skills directory; the self-test travels with it, and there is no npm package or registry.
Session formats are pluggable: one adapter file per tool in `adapters/`, drop in a new one
to support another harness.

## Use

Invoke the script wherever the skill is vendored (shown here as `sg`):

```bash
alias sg='node skills/session-grep/session-grep.mjs'
sg --query "task_started" --before 2 --after 2      # exact term, bounded context
sg --query "sidebar poll triage membership" --any   # multi-word: rarity-ranked, per-word hit counts
sg --query "sidebar poll triage membership" --any --candidates --rerank jev --limit 10
sg --query "sidebar poll triage membership" --any --candidates --filter jev --limit 10
sg --overview                                       # one-line digest per session
sg --skim 269a                                      # one session's conversation, sampled to budget
sg --list-roots                                     # show configured source roots
sg --sources-file ./sources.json --target-root ~/.owner-operator/sessions --query "widget rollout"
```

Searches `~/.claude/projects`, `~/.codex/sessions`, `~/.local/share/opencode`, and
`~/.pi/agent/sessions` by default; `--root DIR` points anywhere, and
`--exclude-re REGEX` (repeatable) removes
any file whose path matches — the hook for enforcing a path blacklist from a wrapper.
If sessions live elsewhere, see Sources below. Full flags and agent guidance:
[skills/session-grep/SKILL.md](skills/session-grep/SKILL.md).

`--rerank jev` adds semantic ordering after lexical candidate retrieval. It requires
`--any --candidates`, a limit of at most 20, and `jev` on `PATH`. Set
`SESSION_GREP_JEV_BIN` to use another executable path. session-grep sends Jev only a
bounded query and one bounded candidate excerpt under synthetic IDs. A candidate Jev
could not score keeps its lexical rank; with nothing scored the order is unchanged.
Request timeouts and retries belong to `jev` (`JEV_TIMEOUT_MS`, `JEV_MAX_RETRIES`).

`--filter jev` narrows instead of reordering: it drops candidates Jev scores below 0.5,
keeps lexical order, and reports how many it removed. Use it to spend the output budget
on relevant sessions rather than to re-rank them. Pools under 10 candidates skip the call,
and a missing or failing `jev` returns the unfiltered result with `jev_filter_skipped=`
naming why, rather than looking like a filter that found nothing.

## Sources

The defaults are the `DEFAULT_SOURCES` constant in
[`skills/session-grep/session-grep.mjs`](skills/session-grep/session-grep.mjs) —
the standard per-user homes for each supported tool. Transcripts live under `$HOME`
per user, not per project, so there is no project-local config to discover; roots
that don't exist are skipped, and zero config works out of the box. Four ways to
search elsewhere, in precedence order:

1. **`--root DIR`** — per call, format auto-detected. Repeatable.
2. **`--sources-file FILE`** — per call path to a JSON array of `{ type, root }`; use
   this when a directory does not reveal its parser type.
3. **`$SESSION_GREP_SOURCES_FILE`** — env path to the same JSON array, useful for a
   global/npx install or CI:

   ```json
   [
     { "type": "codex", "root": "~/alt/codex/sessions" }
   ]
   ```

4. **Edit `DEFAULT_SOURCES`** — the skill is vendored into your repo via
   `npx skills add`, so the file is yours. Supporting a new tool means adding an
   adapter in `skills/session-grep/adapters/` and a line here; commit both.

`--sources-file` and `$SESSION_GREP_SOURCES_FILE` both *replace* the defaults for that run.
Do not combine `--root` and `--sources-file`: `--root` is an untyped one-off override;
use `--target-root` with `--sources-file` to narrow configured typed roots.
Use `--target-root DIR` to narrow a configured source map to one or more roots while
preserving the `{ type, root }` parser mapping, and `--target-type claude|codex|opencode|pi`
to narrow by parser/source type. The older `--source TYPE` spelling is accepted as an
alias for `--target-type TYPE`.

`type` selects the parser, so a relocated store doesn't need the tool's name in its
path. A missing, unparseable, or non-array `--sources-file` fails closed; the ambient
`$SESSION_GREP_SOURCES_FILE` form warns on stderr and falls back to the defaults
(`--list-roots` shows `config_error=true`). Planned adapter targets include Gemini CLI,
Cursor, and other agent harnesses with durable local transcripts.

## Benchmark

`eval/` is a promptfoo benchmark: an agent equipped with session-grep vs a naive-grep
control, rubric-graded questions over real session history, measured in cost,
correctness, tool calls, and time. The harness ships; our transcripts and cases stay
local (documented in [eval/README.md](eval/README.md)). Our result — 29 questions
over 24MB of real sessions, haiku subject:

|  | session-grep | naive control |
|---|---|---|
| correct | **79%** (23/29) | 45% (13/29) |
| cost | **$1.25** (0.41×) | $3.02 |
| tool calls | **130** (3.3× fewer) | 423 |
| time per question | **25s** (2.2× faster) | 54s |

Cheaper on 26/29 questions; $0.054 vs $0.233 per correct answer. Target gate:
≤0.5× cost at ≥ control correctness (`node eval/compare.mjs --gate`).

To create your own eval on your own sessions (and tailor the tool with the
improvement loop), see [eval/README.md](eval/README.md) and
[eval/AUTORESEARCH.md](eval/AUTORESEARCH.md).

## Origin And Owner Operator

Started as [owner-operator](https://github.com/lhotwll217/owner-operator)'s
`sessions-grep` skill; it now lives here as the upstream primitive. Owner Operator
vendors `skills/session-grep/` and wraps it with its own session source config and privacy
blacklist. The typed source seam (`--sources-file`, `--target-root`, `--target-type`, and
`--exclude-re`) is intentionally part of this upstream CLI so Owner Operator does not need
a local primitive patch for its own session store.

## License

MIT
