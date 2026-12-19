# rulings

`rulings` saves decisions you make with AI coding agents so the next session can look them up before asking you again.

Say you told Claude Code to stick with Postgres until you outgrow it. A week later, Codex wants to add Pinecone for retrieval. It can find your original answer, see the question you answered and check whether the decision still stands.

![rulings demo: record a decision, find it later with different wording, and fail the check when a ruling is rewritten](demo/demo.gif)

You choose which decisions should carry over between sessions. Each one gets its own Markdown file in a Git repository you control. You can read the files yourself, share them with your team and check whether anyone has rewritten a decision.

`rulings` includes a CLI and an MCP server. Search runs locally by default and needs no API key. It works alongside agent memory; [see how they differ](#how-this-differs-from-agent-memory).

## Quickstart

You'll need Node 20 or later and Git configured to make commits.

### 1. Create a repository for your decisions

```sh
npm install -g rulings
mkdir decisions && cd decisions
rulings init
git add .gitignore && git commit -m "Initialize rulings"
```

`rulings init` sets up Git if needed and creates two folders. `rulings/` holds decisions. `proposals/` holds suggestions and open questions.

It also downloads the embedding model that search uses (about 550 MB) to `~/.cache/rulings/models`. This happens once per machine. Pass `--no-model` to skip the download.

To keep decisions inside an existing repository, run `rulings init` there.

### 2. Connect your agent

Replace `/path/to/decisions` with the absolute path to the folder you created.

Claude Code:

```sh
claude mcp add rulings -- rulings-mcp --repo /path/to/decisions
```

Codex:

```sh
codex mcp add rulings -- rulings-mcp --repo /path/to/decisions
```

Any other MCP client that uses an `mcpServers` configuration:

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

### 3. Tell your agent when to use it

Run this in each project where your agents work.

```sh
rulings instructions >> AGENTS.md
```

Claude Code reads `CLAUDE.md`, so append the instructions there if you use it.

The instructions tell the agent to search before it asks you to decide something, to ask anyway unless a ruling clearly answers the same question, to record your answer in your exact words, and to leave one-time approvals out. Run `rulings instructions` to read them first.

### 4. Try it

Start a session in your project and ask for a decision.

```text
Before writing any code, settle which database we build on.
```

The agent searches the ledger, finds nothing and asks you. Answer it.

```text
Postgres only. No second datastore until we outgrow it.
```

The agent records your answer. Now start a new session and ask a related question in different words.

```text
Should we add Pinecone for retrieval?
```

The agent finds your earlier answer, cites its id and plans around Postgres without asking you again.

Pinecone never came up in the first conversation. The decision still applies because adding it would introduce a second datastore.

### Tested agents

| Agent | Status | Session id for the `session` field |
| --- | --- | --- |
| Claude Code | Tested with this quickstart | `echo $CLAUDE_CODE_SESSION_ID` |
| Codex | Tested with this quickstart | `echo $CODEX_THREAD_ID` |
| Cursor and other MCP clients | Not tested yet | Use any stable id the client shows you |

Every ruling needs a `session` and a `message` reference so you can trace it back to the conversation. The instructions tell the agent how to fill them in for Claude Code and Codex. When no message id is visible, the agent uses the time of your answer.

Instructions are not a guarantee. In testing, Claude Code answered one decision question without searching the ledger when the prompt asked for a short answer. It searched when the same question was asked without that request, and Codex searched every time. If an agent answers a decision question without citing a ruling or asking you, tell it to check the ledger.

Codex asks you to approve each `rulings` tool call. `codex exec` cannot ask, so it cancels the call. To use `rulings` in `codex exec`, set `approval_mode = "approve"` for each tool in `~/.codex/config.toml`:

```toml
[mcp_servers.rulings.tools.rulings_search]
approval_mode = "approve"
```

## How this differs from agent memory

Agent memory stores what an agent chose to remember, in the agent's words. The agent can rewrite it later. It suits context such as your preferences and the layout of your project.

`rulings` stores what you decided, in your words, next to the question you answered. A ruling cannot be rewritten. To change it, you record a new ruling that supersedes the old one, and both stay on file.

Use both. Let memory carry context. Use `rulings` for decisions your agents must follow.

## Available tools

| Tool | Purpose |
| --- | --- |
| `rulings_search` | Find standing rulings on a subject |
| `rulings_show` | Read one ruling or proposal by ID |
| `rulings_record` | Record a binding ruling |
| `rulings_lean` | File a non-binding preference or open question under `proposals/` |
| `rulings_status` | Change a ruling's status, for example `superseded by <id>` |
| `rulings_audit` | Report supersession chains, holds, conflicts and likely one-time approvals |

`rulings-mcp` communicates over stdio. It starts no background daemon and unloads the model after five idle minutes.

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

## What gets saved

A ruling keeps the words you used, the question you answered and any options you were shown. Here's an excerpt from a ruling file.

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

If the repository has an `origin` remote, `rulings record` commits and pushes the current branch. If another writer has pushed first, it fetches their changes, rebases and retries. If the push fails, the local commit remains.

With no `origin` remote, `rulings record` commits locally. Use `--no-push` to skip the push when a remote exists.

Team use has no access control yet. The `decider` field is whatever the recording agent writes. Anyone who can push can record a ruling. When two rulings disagree, search results and `rulings audit` flag the conflict.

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
| `anthropic-hybrid` (experimental) | A Claude model reranks the local shortlist | `ANTHROPIC_API_KEY` |
| `openai-hybrid` (experimental) | An OpenAI-compatible model reranks the local shortlist | `OPENAI_API_KEY` |
| `local-hybrid` (default) | Local embeddings and BM25 only | none |
| `jev-triple` | Jev starts with the full set of binding rulings and narrows the results over three passes, without local embeddings | `TYPESAFE_API_KEY` |

Jev is the provider this project is tuned and tested against. It returns a probability for each ruling it scores, and ranking improves with it. Get a key from [TypeSafe AI](https://typesafe.ai).

The two experimental approaches work but have not been measured against the project's search evaluation yet.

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
