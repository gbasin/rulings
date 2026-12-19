# CLI

## Commands

```
rulings init [dir]                 create rulings/ and proposals/, download the model
rulings instructions               print the instructions block for AGENTS.md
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
