# rulings

Your coding agents keep asking questions you already answered. `rulings` saves each decision in your own words, and makes agents look it up before they ask again.

You tell Claude Code to stick with Postgres. A week later a Codex session wants to add Pinecone. It finds this, follows it and tells you which ruling it used:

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

Each ruling is one Markdown file in a Git repository you control. Search runs on your machine and needs no API key.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/img/how-it-works-dark.svg">
  <img src="docs/img/how-it-works-light.svg" alt="Your message goes to the agent. The agent searches the ledger: a keyword match and a meaning match are fused into a shortlist, which a provider can rerank. Ranked rulings come back to the agent. If a ruling clearly answers the question, the agent follows it and cites its id. Otherwise it asks you and records your answer in the ledger.">
</picture>

1. **Search before asking.** Before the agent asks you to decide something, or makes a product or design choice itself, it searches the ledger.
2. **Rulings come back.** Search matches on keywords and on meaning, so "add Pinecone" finds "no second datastore". A provider can rerank the shortlist; see [Search](docs/search.md).
3. **Follow or ask.** If a ruling clearly answers the same question, the agent follows it and cites the id so you can overrule it. In every other case it asks you, then records your answer for the next session.

Here is a new Claude Code session answering from a ruling recorded in an earlier one:

![A Claude Code session is asked whether to add Pinecone. It calls rulings, then answers no and cites ruling r-20261201-747c25: Postgres only, no second datastore until we outgrow it.](demo/agent-session.gif)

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

## How this differs from agent memory

Agent memory stores what an agent chose to remember, in the agent's words, and the agent can rewrite it. `rulings` stores what you decided, in your words, next to the question you answered, and a ruling cannot be rewritten.

Use both. Let memory carry context. Use `rulings` for decisions your agents must follow.

## What a ruling keeps

A ruling keeps the words you used, the question you answered, any options you were shown, and a pointer to the session and message where you answered.

- **You change your mind.** Record a new ruling that supersedes the old one. Both stay on file.
- **You haven't decided yet.** `rulings lean` saves a preference or open question. Agents can find it, but it never binds.
- **An approval applies once.** "Yes, merge that PR" should not become a standing instruction. `rulings record` refuses common one-time approvals.
- **Someone edits a ruling.** `rulings check` fails if a ruling's words, question, options or source pointers change after it was recorded. See [Teams and integrity](docs/teams.md).

## Known limits

- **Instructions are not a guarantee.** In testing, Claude Code sometimes answered a decision question without searching when the prompt asked for a short answer. If an agent answers a decision question without citing a ruling or asking you, tell it to check the ledger.
- **Team use has no access control yet.** Anyone who can push to the repository can record a ruling.
- **Cursor and other MCP clients are untested.** Claude Code and Codex are tested with the quickstart.

## More

- [Agents and tools](docs/agents.md): tested agents, session ids, Codex approvals, the six MCP tools
- [Search](docs/search.md): how search ranks, provider reranking with Jev, repository settings
- [CLI](docs/cli.md): commands, recording by hand, environment variables
- [Teams and integrity](docs/teams.md): sharing a ledger, pushes, the CI check

## Development

```sh
npm ci
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT
