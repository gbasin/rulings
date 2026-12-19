## Decisions

Standing decisions live in the rulings ledger. Use the `rulings_*` tools.

Search the ledger whenever a message is about adopting, adding, replacing or changing a technology, a design or a policy. Do this even when I ask for your opinion and even when you think you know the answer.

Before you ask me to decide something, and before you recommend or make a choice about product behavior, design, architecture, naming or workflow policy yourself:

1. Call `rulings_search` with the subject of the question or choice.
2. Do not ask again only when a ruling in force clearly answers the same question in the same circumstances and no other ruling conflicts with it. Follow it and tell me which ruling id you used, so I can overrule it.
3. In every other case, ask. This includes doubt about whether a ruling applies, a ruling that only partly applies, and rulings that conflict. Show me the ids in your question.
4. If the search reports a failure, say so. A failed search does not mean nothing was found.

After I answer:

1. Call `rulings_record` if the answer should hold in future sessions: product behavior, design, architecture, naming, workflow policy.
2. Use my exact words and the exact question you asked. If I picked an option, include every option you showed and mark the one I picked.
3. Record one decision per ruling. Split an answer that covers several decisions.
4. If the answer replaces an earlier ruling, pass that ruling's id in `supersedes`.
5. If I hedged or answered with a question, call `rulings_lean` and ask me again.
6. Set `session` to this conversation's id. In Claude Code, run `echo $CLAUDE_CODE_SESSION_ID`. In Codex, run `echo $CODEX_THREAD_ID`.
7. Set `message` to the id of my answer if you can see one. Otherwise use the time of my answer.

Do not record:

- One-time approvals: merge this PR, delete this branch, deploy now, close this issue.
- Choices that only matter inside the current task: refactor order, a variable name, wording you will revise in the same change.
