# rulings

On a big enough project, built over time or with a team, coding agents get confused. Enough decisions get made that careful prompting and a well-structured repository cannot carry them all. Agent memory helps sometimes. It can as easily cause trouble, because agents reword and summarize what you said, or stop maintaining it.

`rulings` is a Git repository of the exact words and instructions you gave. Your agents are prompted to search it before they ask you something, and to record your answer when you give one. They are, literally, your rulings.

You tell Claude Code to stick with Postgres. A week later a Codex session wants to add Pinecone. It finds this ruling, follows it and tells you which one it used. Here is an excerpt:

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

Each ruling is one Markdown file in a Git repository you control. Search runs on your machine by default and needs no API key. The embedding model it uses is a one-time download of about 550 MB.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gbasin/rulings/main/docs/img/how-it-works-dark.svg">
  <img src="https://raw.githubusercontent.com/gbasin/rulings/main/docs/img/how-it-works-light.svg" alt="The agent searches a Git ledger using keywords and local embeddings. An optional provider reranks the matches. The agent reads likely rulings, follows and cites one that clearly applies, or asks you and records a lasting answer.">
</picture>

1. **Search before deciding.** The agent searches the ledger before it asks you to decide something, and before it makes a product, design or architecture choice itself.
2. **Read the likely matches.** Search combines a keyword match with a meaning match, so a question about Pinecone can turn up a ruling about a second datastore. The agent opens each likely ruling with `rulings_show` to check its words and status. A provider can rerank the shortlist; see [Search](docs/search.md).
3. **Follow or ask.** The agent follows a ruling only when it clearly answers the same question and no other ruling conflicts with it or narrows it. It cites the id so you can overrule it. Otherwise it asks you. It records answers that should last, and saves a hedge as a lean that does not bind.

The agent does this because your project instructions tell it to. It can still skip a search; see [Known limits](#known-limits).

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

Claude Code (`--scope user` makes the ledger available in every project):

```sh
claude mcp add --scope user rulings -- rulings-mcp --repo /path/to/decisions
```

Codex:

```sh
codex mcp add rulings -- rulings-mcp --repo /path/to/decisions
```

`codex exec` cancels tool calls it cannot ask you about. See [Agents and tools](docs/agents.md#tested-agents) before you run unattended sessions.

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

Run `rulings instructions` to read them before you append them.

### 4. Find the decisions you already made

Run this in a project where you have used Claude Code or Codex.

```sh
rulings --repo /path/to/decisions bootstrap
```

It extracts what you typed and picked in that project's sessions over the last 30 days, and prints a prompt. Give the prompt to your agent. The agent drafts rulings from your exact words and asks you which ones still hold. Nothing binds until you confirm it.

Use `--since 90d` or `--all` to look further back. See [Bootstrap](docs/cli.md#bootstrap) for what it reads and where it keeps the extract.

### 5. Try it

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

The agent should find your earlier answer, cite its id and plan around Postgres without asking you again. Pinecone never came up in the first conversation; the ruling applies because it would be a second datastore.

![A Claude Code session is asked whether to add Pinecone. It calls rulings, then answers no and cites a ruling: Postgres only, no second datastore until we outgrow it.](https://raw.githubusercontent.com/gbasin/rulings/main/demo/agent-session.png)

### What recording does

Recording commits the ruling to Git, and pushes if the repository has an `origin` remote.

If a supported provider key is set in the environment, recording also sends the question, your answer and the options to that provider to check for a one-time approval. Set `RULINGS_ONE_TIME_GATE=off` to turn that off.

## How this differs from agent memory

Agent memory stores what an agent chose to remember, in the agent's words, and the agent can rewrite it. It suits preferences and project context.

A ruling keeps the answer you typed or picked, the question you answered and a pointer to the conversation. To change a decision you record a new ruling that supersedes the old one, and Git keeps both. Use both tools.

## What a ruling keeps

A ruling keeps the words you used, the question you answered, any options you were shown, and a pointer to the session and message where you answered.

- **You change your mind.** Record a new ruling that supersedes the old one. Both stay on file.
- **You haven't decided yet.** `rulings lean` saves a preference or open question. Agents can find it, but it never binds.
- **An approval applies once.** "Yes, merge this PR" should not become a standing instruction. `rulings record` refuses common one-time approvals; see [how the check works](docs/cli.md#when-an-approval-applies-only-once).
- **Someone edits a ruling.** `rulings check` compares each ruling with the commit that added it, and fails if the words, question, options or source pointers changed. It needs the repository's Git history. See [Teams and integrity](docs/teams.md).

## Known limits

- **Agents can skip the search.** In testing, Claude Code sometimes skipped the ledger when the prompt asked for a short answer. If an agent answers a decision question without citing a ruling or asking you, tell it to check the ledger.
- **Team use has no access control yet.** Anyone who can push to the repository can record a ruling.
- **Cursor and other MCP clients are untested.** Claude Code and Codex are tested with the quickstart.

## Reference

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
