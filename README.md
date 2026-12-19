# rulings

`rulings` saves decisions you make with AI coding agents so the next session can look them up before asking you again.

Say you told Claude Code to stick with Postgres until you outgrow it. A week later, Codex wants to add Pinecone for retrieval. It can find your original answer, see the question you answered and check whether the decision still stands.

![rulings demo: record a decision, find it later with different wording, and fail the check when a ruling is rewritten](demo/demo.gif)

You choose which decisions should carry over between sessions. Each one gets its own Markdown file in a Git repository you control. You can read the files yourself, share them with your team and check whether anyone has rewritten a decision.

`rulings` includes a CLI and an MCP server. Search runs locally by default and needs no API key.

## Quickstart

You'll need Node 20 or later and Git configured to make commits.

### 1. Create a repository for your decisions

These commands create a new repository for your decisions. To keep decisions inside an existing repository, run `rulings init` there.

```sh
npm install -g rulings
mkdir decisions && cd decisions
rulings init
```

`rulings init` sets up Git if needed and creates two folders. `rulings/` holds decisions. `proposals/` holds suggestions and open questions.

### 2. Record a decision

Your agent can do this for you [through MCP](#connect-your-agent). For now, paste this example into your terminal.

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

This creates a Markdown file and commits it locally. `--no-push` skips the Git push.

If you already have a supported provider key in your environment, recording can send the question, answer and options to that provider to check for one-time approvals. Set `RULINGS_ONE_TIME_GATE=off` to disable that provider check.

### 3. Find the decision

For a quick keyword search without a model download, run:

```sh
rulings search "Postgres" --no-model
```

Now try a question that uses different words.

```sh
rulings search "can I add Pinecone for retrieval?"
```

The first search with the default settings downloads an embedding model (about 520 MB) to `~/.cache/rulings/models`. Later searches can run offline.

Look for the original answer in the results.

```
- r-20260108-d28d23 | 2026-01-08 | status: in force
  words: "Postgres only. No second datastore until we outgrow it"
  question: Which database do we build on?
```

Pinecone never came up in the original conversation. The decision still matters because adding it would introduce a second datastore.

## Connect your agent

Point each agent at the same decisions repository. Replace `/path/to/decisions` with the absolute path to the folder you created.

### Claude Code

Run this command from your project.

```sh
claude mcp add rulings -- rulings-mcp --repo /path/to/decisions
```

### Other MCP clients

If your client uses an `mcpServers` configuration, add this entry.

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

### Tell your agent when to use it

Add these instructions to your project's `AGENTS.md` or `CLAUDE.md`.

```markdown
Before you ask me to decide something, call `rulings_search`. If a ruling in force
answers the question, follow it and cite its id. When I decide something that should
hold in future sessions, call `rulings_record` with my exact words and the exact
question I answered.
```

If you're keeping the repository local, add this instruction too.

```markdown
Set `no_push` to `true` when you call `rulings_record`, `rulings_lean`
or `rulings_status`.
```

Start a new session. Ask your agent whether it can add Pinecone for retrieval. Check that it finds and cites the Postgres decision.

### Available tools

| Tool | Purpose |
| --- | --- |
| `rulings_search` | Find standing rulings on a subject |
| `rulings_show` | Read one ruling or proposal by ID |
| `rulings_record` | Record a binding ruling |
| `rulings_lean` | File a non-binding preference or open question under `proposals/` |
| `rulings_status` | Change a ruling's status, for example `superseded by <id>` |
| `rulings_audit` | Report supersession chains, holds, conflicts and likely one-time approvals |

`rulings-mcp` communicates over stdio. It starts no background daemon and unloads the model after five idle minutes.

## What gets saved

A ruling keeps the words you used, the question you answered and any options you were shown. Here's an excerpt from the file the quickstart creates.

```markdown
---
status: in force
---
# Ruling r-20260108-d28d23

Ruled 2026-01-08 by Alice, by picking an option an agent wrote.

## Words

> Postgres only. No second datastore until we outgrow it

## The question

> Which database do we build on?

## Options shown

- Postgres only. No second datastore until we outgrow it **(picked)**
- Add Redis for queues now
```

The file also includes a `Record` section. Its `session` and `message` fields point back to the conversation where you made the decision.

The `kind` field tells you who wrote the answer. `typed` means you wrote it yourself. `picked` means you chose an option the agent wrote.

### When you change your mind

Record a new ruling with `--supersedes <id>`. `rulings` commits the new decision and changes the old one's status to `superseded by <new id>`. You can still read the original decision.

### When you haven't decided yet

Use `rulings lean` to save a preference or an open question. Agents can find it in search results, but it never counts as a binding decision.

### When an approval applies only once

"Yes, merge that PR" shouldn't become a standing instruction to merge PRs.

`rulings record` checks for common one-time approvals locally. If a supported provider key is available, it also asks a model to review the exchange by default.

Use `--allow-one-time` to override both checks when the answer really is a standing decision.

## Share decisions with your team

Give your agents access to the same Git repository.

By default, `rulings record` commits locally and tries to push the current branch to `origin`. If another writer has pushed first, it fetches their changes, rebases and retries.

If the push fails, the local commit remains. Use `--no-push` when you want to commit locally without attempting a push.

## Check for rewritten decisions

Run `rulings check` to compare each ruling with the commit that first added it. The check fails if someone changes the original words, question, options or source references.

You can change a ruling's status without rewriting the decision itself.

To run the check in GitHub Actions, include these steps in your workflow.

```yaml
- uses: actions/checkout@v4
  with:
    fetch-depth: 0   # check compares each ruling with the commit that added it
- run: npx rulings check
```

The check needs the repository's history to find the original commits.

## Search options

The default search combines two ways of finding a decision. Keyword search looks for matching words. An embedding model looks for similar meaning.

Under the hood, `rulings` combines BM25 and local embeddings (`nomic-ai/nomic-embed-text-v1.5`, ONNX) using Reciprocal Rank Fusion.

You can also send search candidates to a provider for a second ranking pass. Set the provider's API key and choose an approach with `--approach`.

| Approach | Ranking | Key |
| --- | --- | --- |
| `jev-hybrid` | [Jev](https://typesafe.ai) scores how relevant each ruling on the local shortlist is to your question | `TYPESAFE_API_KEY` |
| `anthropic-hybrid` | A Claude model reranks the local shortlist | `ANTHROPIC_API_KEY` |
| `openai-hybrid` | An OpenAI-compatible model reranks the local shortlist | `OPENAI_API_KEY` |
| `local-hybrid` (default) | Local embeddings and BM25 only | none |
| `jev-triple` | Jev starts with the full set of binding rulings and narrows the results over three passes, without local embeddings | `TYPESAFE_API_KEY` |

Jev is the provider this project is tuned and tested against. It returns a probability for each ruling it scores.

To use another OpenAI-compatible provider, set `RULINGS_OPENAI_BASE_URL` and select `openai-hybrid`.

### Repository settings

Create `rulings.config.json` in the root of your decisions repository to set defaults for everyone who uses it.

This example uses Jev to rerank local results. It falls back to `jev-triple` if the local embedding dependency is missing.

```json
{
  "approach": "jev-hybrid",
  "fallbackApproach": "jev-triple",
  "oneTimeGate": "auto"
}
```

The `oneTimeGate` setting controls the provider check when you record a decision. It's independent of your search settings.

## CLI reference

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

Use `--repo <path>` or set `RULINGS_REPO` to run commands from outside your decisions repository.

Run `rulings --help` for command usage and flags.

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

## Development

```sh
npm ci
npm test
vhs demo/demo.tape   # regenerate the demo GIF
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT
