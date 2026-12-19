# Search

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
