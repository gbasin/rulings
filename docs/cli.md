# CLI

## Commands

```
rulings init [dir]                 create rulings/ and proposals/, download the model
rulings instructions               print the instructions block for AGENTS.md
rulings bootstrap                  find decisions in a project's past agent sessions
rulings record <file|->            record a ruling
rulings lean <file|->              file a lean or question (never binds)
rulings search "<subject>"         search standing rulings
rulings show <id>                  print one ruling or proposal
rulings status <id> "<status>"     change a ruling's status header
rulings check                      verify that no ruling was rewritten
rulings audit [--json]             maintenance findings
```

Use `--repo <path>` or set `RULINGS_REPO` to run commands from outside your decisions repository.

Run `rulings --help` for command usage and flags.

## Bootstrap

`rulings bootstrap` finds decisions you already made in past agent sessions, so a new ledger does not start empty.

```
rulings bootstrap [--project <dir>] [--since 30d | --all] [--agent claude,codex]
rulings bootstrap propose <drafts.jsonl>   check quotes and file proposals
rulings bootstrap pending                  list unconfirmed proposals
rulings bootstrap show <ref>               print one extracted answer in full
rulings bootstrap accept <id> ...          turn confirmed proposals into rulings
rulings bootstrap reject <id> ...          delete proposals
```

1. The scan reads local Claude Code and Codex transcripts for the project. The default project is the current folder. It prints a prompt for your agent.
2. Your agent reads the extract and drafts one line per decision.
3. `propose` compares each quote with your answer, word for word, and refuses any that differ. It files the rest in `proposals/bootstrap/`. Proposals never bind.
4. Your agent asks you which ones still hold, and runs `accept` or `reject`.

**What it reads.** Only messages you typed and options you picked, with the question or agent message before them. It skips subagents, `claude -p` and `codex exec` runs, because a program wrote those prompts. It also skips bare replies such as "ok".

**Where the extract goes.** `.cache/bootstrap/` in the decisions repository. It is never committed. The scan itself sends nothing over the network, but your agent sends what it reads to its own model provider. Proposals and rulings are committed, and pushed if the repository has an `origin` remote. Pass `--no-push` to keep them local.

**How far back.** Use `--since` with days, weeks, months or a date (`30d`, `8w`, `6m`, `2026-01-31`), or `--all`. If the extract is more than one session can read well, the scan suggests a shorter span. Claude Code deletes old transcripts, after 30 days by default, so `--all` may not reach far.

**Moved projects.** Pass `--project` twice, with the current path and the old one.

## Record a decision by hand

Agents normally record through MCP. You can also pass a JSON file to the CLI.

```sh
rulings record - <<'JSON'
{
  "date": "2026-01-08",
  "decider": "Alice",
  "session": "session-123",
  "message": "msg-45",
  "kind": "picked",
  "words": "Postgres only. No second datastore until we outgrow it",
  "question": "Which database do we build on?",
  "options": [
    { "label": "Postgres only. No second datastore until we outgrow it", "picked": true },
    { "label": "Add Redis for queues now" }
  ]
}
JSON
```

This creates `rulings/r-20260108-d28d23.md` and commits it.

Search by keyword with no model:

```sh
rulings search "Postgres" --no-model
```

Search by meaning:

```sh
rulings search "can I add Pinecone for retrieval?"
```

## Rulings in detail

The file also includes a `Record` section. Its `session` and `message` fields point back to the conversation where you made the decision.

The `kind` field tells you who wrote the answer. `typed` means you wrote it yourself. `picked` means you chose an option the agent wrote.

### When you change your mind

Record a new ruling with `--supersedes <id>`. `rulings` commits the new decision and changes the old one's status to `superseded by <new id>`. You can still read the original decision.

Other rulings may cite the one you replaced. If any that are still in force do, `record` and `status` list them so your agent can ask you whether they still hold. With `record --json`, `stdout` stays valid JSON (with `citingReview`) and `stderr` also gets a one-line alert when citing rulings exist, so parse `stdout` without merging `2>&1`. `rulings show` prints a notice on a ruling that cites one no longer in force, and `rulings audit` lists them all. Nothing changes status on its own.

This works from ruling ids written in the text, such as `r-20260108-d28d23`. It skips ids that are only a number, and it can't find a ruling that depends on another without naming it.

### When you haven't decided yet

Use `rulings lean` to save a preference or an open question. Agents can find it in search results, but it never counts as a binding decision.

### When an approval applies only once

"Yes, merge this PR" shouldn't become a standing instruction to merge PRs.

`rulings record` checks for common one-time approvals locally. If a supported provider key is available, it also asks a model to review the exchange by default.

Use `--allow-one-time` to override both checks when the answer really is a standing decision.

## Environment variables

| Variable | Effect |
| --- | --- |
| `RULINGS_REPO` | Path to the decisions repository |
| `RULINGS_MODEL_CACHE_DIR` | Where the embedding model is stored (default `~/.cache/rulings/models`) |
| `RULINGS_EMBED_LOCAL_ONLY=1` | Never download a model |
| `RULINGS_EMBED_MODEL` | Use a different embedding model |
| `RULINGS_ANTHROPIC_MODEL`, `RULINGS_OPENAI_MODEL` | Model used for reranking |
| `RULINGS_OPENAI_BASE_URL` | Endpoint for OpenAI-compatible providers |
| `RULINGS_ONE_TIME_GATE` | `auto`, `off`, or a provider name |
| `RULINGS_MCP_IDLE_UNLOAD_MS` | Idle time before the MCP server unloads the model |
