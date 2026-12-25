# rulings

Coding agents start off great. Then the project gets big, or old, or a few more people join. No matter how carefully you prompt or structure the repo, enough decisions pile up that the agents get confused. You settled something three weeks ago, and here's a new session asking about it again. Or worse, not asking.

Agent memory helps sometimes. It can just as easily cause trouble, because agents reword what you said, summarize it, or forget to maintain it.

The best solution I've found is a Git repository of my exact words. Agents are told to search it before they ask me something, and to add to it when I answer. Literally, my rulings.

You don't have to start from zero, either. `rulings bootstrap` goes through your past Claude Code and Codex sessions, finds decisions you already made, and has your agent ask which ones still hold.

It isn't only for code. My own rulings also cover product, design, compliance and vendors. Other agents that support MCP should work too, but I've only tested coding agents.

Here's an example. You tell Claude Code to stick with Postgres. A week later, a Codex session wants to add Pinecone. It finds this and follows it:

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

Each ruling is a Markdown file in a repo you control, which the docs call the ledger. Search runs on your machine and doesn't need an API key, though it does download a 550 MB embedding model once.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://raw.githubusercontent.com/gbasin/rulings/main/docs/img/how-it-works-dark.svg">
  <img src="https://raw.githubusercontent.com/gbasin/rulings/main/docs/img/how-it-works-light.svg" alt="The agent searches a Git ledger using keywords and local embeddings. An optional provider reranks the matches. The agent reads likely rulings, follows and cites one that clearly applies, or asks you and records a lasting answer.">
</picture>

1. **Search first.** The agent searches your rulings before it asks you to decide something, and before it makes a product, design or architecture choice on its own.
2. **Read the matches.** Search looks at keywords and meaning, so a question about Pinecone can turn up a ruling about second datastores. The agent opens the likely ones with `rulings_show` to see what you actually said. I also have a second model [score the matches](#the-search-setup-i-use).
3. **Follow it or ask.** If a ruling clearly answers the question, the agent follows it and tells you which one, so you can overrule it. If it's only a partial match, or two rulings conflict, it asks you. Answers that should last get recorded. If you hedge, that gets saved too, but it doesn't bind.

Agents do this because your project instructions tell them to. They can still skip a step; see [Known limits](#known-limits).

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

Open Claude Code or Codex in a project where you've used either one, and tell it:

```text
Run `rulings --repo /path/to/decisions bootstrap` and follow the prompt it prints.
```

The command pulls out what you typed or picked in that project over the last 30 days. Your agent drafts rulings from your exact words, then asks you which ones still hold. A draft that misquotes you is refused, and nothing binds until you confirm it.

To go further back, use `--since 90d` or `--all`. [Bootstrap](docs/cli.md#bootstrap) covers what it reads and where that goes.

### 5. Try it

Start a session in your project and ask for a decision.

```text
Before writing any code, settle which database we build on.
```

If there's no ruling on it yet, the agent asks you. Answer it.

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

## The search setup I use

The default search is local and free. On my own ledger, I add [Jev](https://typesafe.ai), a model that returns a probability instead of text. It works in three passes:

1. **Shortlist, on your machine.** Keywords and embeddings narrow the ledger to 400 rulings.
2. **Is it relevant?** Jev scores all 400 against the question.
3. **Does it answer the question?** Jev scores the top 150 again, more strictly, and that decides the order.

What I like most is that it can say no. Similarity search always returns something. Jev's scores have a cutoff, so when nothing passes, the agent is told there's probably no ruling and asks me.

I tested it on 60 questions against my ledger of about 2,800 searchable rulings. Of the 40 questions with a ruling to find, it ranked a right one first on 36. Of the 20 without one, it said so on 19. A search took about a second and cost about 0.4 cents. I picked the settings using those same questions, so expect somewhat worse on yours.

To use it, get a TypeSafe key, set `TYPESAFE_API_KEY`, and add this `rulings.config.json` to your ledger:

```json
{ "approach": "jev-hybrid" }
```

This sends your question and the shortlisted rulings to TypeSafe. [Search](docs/search.md) covers the other approaches.

## How this differs from agent memory

Memory is what the agent chose to remember, in its own words, and it can rewrite that whenever it likes. That's fine for preferences and general context.

A ruling is what you said, plus the question you were answering, the options you were shown, and where you said it. It isn't meant to be edited, and `rulings check` fails if someone does. I use both memory and rulings.

## Common cases

- **You change your mind.** Record a new ruling that supersedes the old one. Both stay on file.
- **You're not sure yet.** `rulings lean` saves a preference or open question. Agents can find it, but it never binds.
- **You approve something once.** "Yes, merge this PR" is not a policy. `rulings record` refuses common one-time approvals; see [how the check works](docs/cli.md#when-an-approval-applies-only-once).
- **Someone edits a ruling.** `rulings check` compares each ruling with the commit that added it, and fails if the words, question, options or source pointers changed. It needs the repository's Git history. See [Teams and integrity](docs/teams.md).

## Known limits

- **Agents can skip the search.** Nothing forces them to look. I had an agent audit 123 questions mine asked me over two weeks, and they had searched first on 96 of them. Pretty good, not perfect. If an agent makes a decision without citing a ruling or asking you, tell it to check.
- **There's no access control.** Anyone who can push to the repo can record a ruling.
- **I've only tested Claude Code and Codex.** Cursor and other MCP clients may well work. `bootstrap` only reads Claude Code and Codex sessions.

## Reference

- [Agents and tools](docs/agents.md): tested agents, session ids, Codex approvals, the six MCP tools
- [Search](docs/search.md): how search ranks, provider reranking with Jev, repository settings
- [CLI](docs/cli.md): commands, bootstrap, recording by hand, environment variables
- [Teams and integrity](docs/teams.md): sharing a ledger, pushes, the CI check

## Development

```sh
npm ci
npm test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CHANGELOG.md](CHANGELOG.md).

## License

MIT
