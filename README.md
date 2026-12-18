# rulings

Git-backed immutable decision ledger with zero-key local hybrid search and an MCP server for AI coding agents.

Every recorded ruling captures the decision-maker's exact words and the exact question answered into an append-only Markdown record committed to Git. Only a file's YAML `status:` header can change later (for example when a newer ruling supersedes it); the words, question, options, and pointers are checked for immutability in CI.

## Install

```sh
npm install -g rulings
```

Or via Homebrew:

```sh
brew install gbasin/tap/rulings
```

Or run from a project's `devDependencies`:

```sh
npx rulings init
```

## Quickstart

Initialize a rulings repository (or add `rulings/` and `proposals/` to an existing repo):

```sh
rulings init
```

Record a standing ruling:

```sh
rulings record - --no-push <<'JSON'
{
  "date": "2026-01-15",
  "decider": "Alice Smith",
  "session": "session-123",
  "message": "msg-45",
  "kind": "picked",
  "words": "Prefer local-first hybrid search by default",
  "question": "How should the CLI rank decisions when no API key is configured?",
  "options": [
    { "label": "Prefer local-first hybrid search by default", "picked": true },
    { "label": "Require an external API key on install" }
  ]
}
JSON
```

Search standing rulings before asking again:

```sh
rulings search "default search mode without an API key"
rulings show r-20260115-abcdef
rulings status r-20260115-abcdef "superseded by r-20260201-123456" --no-push
rulings check
rulings audit --json
```

Omit `--no-push` once an `origin` remote is configured to commit and push directly to remote `main` with automatic rebase retry. Use `--repo <path>` or `RULINGS_REPO` when running outside the repository root.

## Search modes

Unconfigured repositories default to **`local-hybrid`** ($0, offline ONNX embeddings using `nomic-ai/nomic-embed-text-v1.5` fused with BM25 via Reciprocal Rank Fusion).

Configure repo defaults in `rulings.config.json`:

```json
{
  "approach": "local-hybrid",
  "oneTimeGate": "auto"
}
```

Optional keys in `rulings.config.json`:
- `approach`: default search mode (`local-hybrid`, `anthropic-hybrid`, `openai-hybrid`, `jev-hybrid`, `jev-triple`)
- `fallbackApproach`: reranker fallback when ONNX is unavailable (e.g., `"jev-triple"` for `"jev-hybrid"`)
- `anthropicModel` / `openaiModel`: default judge model when using `anthropic-hybrid` or `openai-hybrid` (overridden by `RULINGS_ANTHROPIC_MODEL` / `RULINGS_OPENAI_MODEL`)

Supported `--approach` values:
- `local-hybrid` (default, zero API keys, local ONNX + BM25 RRF)
- `anthropic-hybrid` (Stage 0 local shortlist + Anthropic reranker via `ANTHROPIC_API_KEY`, configurable `RULINGS_ANTHROPIC_MODEL`)
- `openai-hybrid` (Stage 0 local shortlist + OpenAI-compatible reranker via `OPENAI_API_KEY`, configurable `RULINGS_OPENAI_MODEL` and `RULINGS_OPENAI_BASE_URL`)
- `jev-hybrid` (Stage 0 local shortlist + Jev `noul` scorer via `TYPESAFE_API_KEY`)
- `jev-triple` (full-corpus 3-pass Jev without local embeddings)

## One-time approval write gate

`rulings record` combines a lightweight structural check with an optional semantic write gate (`src/lib/gate.mjs`) so transient operational approvals (landing a specific PR, deleting a branch, running a one-off deploy) are blocked from polluting permanent standing rulings unless `--allow-one-time` is passed. If no remote key is configured, the semantic gate skips gracefully offline.

## MCP server

`rulings` ships a zero-daemon stdio MCP server (`rulings-mcp`) with tools `rulings_search`, `rulings_show`, `rulings_record`, `rulings_lean`, `rulings_status`, and `rulings_audit`. It lazy-loads the ONNX pipeline on first semantic search and unloads it automatically after 5 minutes of idle time (`RULINGS_MCP_IDLE_UNLOAD_MS`).

```json
{
  "mcpServers": {
    "rulings": {
      "command": "rulings-mcp",
      "args": ["--repo", "/path/to/your/rulings-repo"]
    }
  }
}
```

## License

MIT
