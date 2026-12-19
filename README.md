# rulings

A decision ledger for AI coding agents. You answer a question once, and every later agent session finds that answer before it asks again.

![rulings demo: record a decision, find it later with different wording, and fail the check when a ruling is rewritten](demo/demo.gif)

A new agent session cannot see the chat where you chose a database, a merge policy or the launch scope, so it asks again. Notes files do not fix this, because agents edit them.

`rulings` stores each decision as a Markdown file in a Git repository:

- A ruling holds the decider's words and the question they answered, verbatim.
- After a ruling is committed, only its `status:` header can change. `rulings check` fails on any other edit, in a hook or in CI.
- Search matches on meaning: "Can I add Pinecone?" finds "Postgres only. No second datastore." It runs on your machine with no API key.
- An MCP server gives agents `rulings_search` to call before they ask and `rulings_record` to call after you answer.

## Quickstart

Requires Node 20 or later and Git.

```sh
npm install -g rulings
mkdir decisions && cd decisions
rulings init
```

Record a ruling. Agents normally do this through MCP; by hand it is a JSON file:

```sh
rulings record - --no-push <<'JSON'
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

Search it with different words:

```sh
rulings search "can I add Pinecone for retrieval?"
```

```
== Ranked candidates for review ==
- r-20260108-9f8f0e | 2026-01-08 | status: in force
  words: "Postgres only. No second datastore until we outgrow it"
  question: Which database do we build on?
```

The first search downloads the embedding model (about 520 MB) to `~/.cache/rulings/models`. This happens once. Later searches run offline.

## Use it from an agent

`rulings-mcp` is a stdio MCP server. It starts no daemon and unloads the model after five idle minutes.

Claude Code:

```sh
claude mcp add rulings -- rulings-mcp --repo /path/to/decisions
```

Any other MCP client:

```json
{
  "mcpServers": {
    "rulings": {
      "command": "rulings-mcp",
      "args": ["--repo", "/path/to/decisions"]
    }
  }
}
```

Then tell your agents when to use it. Add this to `AGENTS.md` or `CLAUDE.md`:

```markdown
Before you ask me to decide something, call `rulings_search`. If a ruling in force
answers the question, follow it and cite its id. When I decide something that should
hold in future sessions, call `rulings_record` with my exact words and the exact
question I answered.
```

| Tool | Purpose |
| --- | --- |
| `rulings_search` | Find standing rulings on a subject |
| `rulings_show` | Read one ruling or proposal by id |
| `rulings_record` | Record a binding ruling |
| `rulings_lean` | File a non-binding lean or open question under `proposals/` |
| `rulings_status` | Change a ruling's status, for example `superseded by <id>` |
| `rulings_audit` | Report supersession chains, holds, conflicts and likely one-time approvals |

## What a ruling looks like

```markdown
---
status: in force
---
# Ruling r-20260108-9f8f0e

Ruled 2026-01-08 by Alice, by picking an option an agent wrote.

## Words

> Postgres only. No second datastore until we outgrow it

## The question

> Which database do we build on?

## Options shown

- Postgres only. No second datastore until we outgrow it **(picked)**
- Add Redis for queues now
```

`kind` is `picked` when the decider chose an option an agent wrote, and `typed` when the words are their own. `session` and `message` point back to where the decision was made.

To change a decision, record a new ruling with `--supersedes <id>`. The old one stays on file with the status `superseded by <new id>`.

`rulings record` commits the file. With an `origin` remote it also pushes to `main` and retries on conflict, so several agents can write to one ledger. Pass `--no-push` to commit only.

### Keeping one-off approvals out

An approval such as "yes, merge that PR" applies once and should not be stored as a standing ruling. When a provider key is set, `rulings record` asks a model whether the exchange is a one-time approval and refuses it unless you pass `--allow-one-time`. With no key the gate is skipped.

## Search

The default mode needs no key. It combines local embeddings (`nomic-ai/nomic-embed-text-v1.5`, ONNX) with BM25 keyword scores using Reciprocal Rank Fusion.

A provider can then judge the local shortlist. Set a key and choose the approach:

| Approach | Ranking | Key |
| --- | --- | --- |
| `jev-hybrid` | Local shortlist, then [Jev](https://typesafe.ai) scores each ruling as a probability that it bears on the question | `TYPESAFE_API_KEY` |
| `anthropic-hybrid` | Local shortlist, then a Claude model reranks | `ANTHROPIC_API_KEY` |
| `openai-hybrid` | Local shortlist, then any OpenAI-compatible model reranks | `OPENAI_API_KEY` |
| `local-hybrid` (default) | Local embeddings and BM25 only | none |
| `jev-triple` | Jev scores the full ledger in three passes, with no local embeddings | `TYPESAFE_API_KEY` |

Jev is the provider this project is tuned and tested against. It returns a calibrated probability per ruling in one batched request and bills input tokens only, about $0.04 per million when this was written. `openai-hybrid` reaches other vendors through `RULINGS_OPENAI_BASE_URL`.

Set the default per repository in `rulings.config.json`:

```json
{
  "approach": "jev-hybrid",
  "fallbackApproach": "jev-triple",
  "oneTimeGate": "auto"
}
```

## Commands

```
rulings init [dir]                 create rulings/ and proposals/
rulings record <file|->            record a ruling
rulings lean <file|->              file a lean or question (never binds)
rulings search "<subject>"         search standing rulings
rulings show <id>                  print one ruling or proposal
rulings status <id> "<status>"     change a ruling's status header
rulings check                      verify that no ruling was rewritten
rulings audit [--json]             maintenance findings
```

Run outside the ledger with `--repo <path>` or `RULINGS_REPO`. Run `rulings --help` for every flag.

## Configuration

| Variable | Effect |
| --- | --- |
| `RULINGS_REPO` | Path to the ledger |
| `RULINGS_MODEL_CACHE_DIR` | Where the embedding model is stored (default `~/.cache/rulings/models`) |
| `RULINGS_EMBED_LOCAL_ONLY=1` | Never download a model |
| `RULINGS_EMBED_MODEL` | Use a different embedding model |
| `RULINGS_ANTHROPIC_MODEL`, `RULINGS_OPENAI_MODEL` | Model used for reranking |
| `RULINGS_OPENAI_BASE_URL` | Endpoint for OpenAI-compatible providers |
| `RULINGS_ONE_TIME_GATE` | `auto`, `off`, or a provider name |
| `RULINGS_MCP_IDLE_UNLOAD_MS` | Idle time before the MCP server unloads the model |

## Enforce immutability in CI

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0   # check compares each ruling with the commit that added it
- run: npx rulings check
```

`rulings check` exits non-zero when the words, question, options or record of any ruling differ from the commit that added it.

## Development

```sh
npm ci
npm test
vhs demo/demo.tape   # regenerate the demo GIF
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT
