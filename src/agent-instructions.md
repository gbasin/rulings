## Decisions

Standing decisions live in the rulings ledger. Use the `rulings_*` tools.

Search the ledger whenever a message is about adopting, adding, replacing or changing a technology, a design or a policy. Do this even when I ask for your opinion and even when you think you know the answer.

Before you ask me to decide something, and before you recommend or make a choice about product behavior, design, architecture, naming or workflow policy yourself:

1. Call `rulings_search` with the subject of the question or choice.
2. If the search reports a failure, it has not shown that nothing is on record. Do not ask me because of it. Search again, and if it still fails, tell me the search failed.
3. Read each likely match with `rulings_show`. Search results are leads, not the ruling.
4. Skip the question only when a ruling in force, as shown, clearly answers the same question in the same circumstances and no other ruling conflicts with it or narrows it. Follow it and tell me which ruling id you used, so I can overrule it.
5. In every other case, ask. This includes doubt about whether a ruling applies, a ruling that only partly applies, and rulings that conflict. Show me the ids in your question.

After I answer, if the answer should hold in future sessions (product behavior, design, architecture, naming, workflow policy):

1. If I hedged or answered with a question, call `rulings_lean` and ask me again. Do not record it.
2. Record one decision per ruling. When an answer covers several decisions, put in each ruling only the part of my words, or the option I picked, that carries that decision. Leave out parts that are one-time approvals.
3. Use my exact words and the exact question you asked. If I picked an option, include every option you showed and mark the one I picked.
4. Set `session` to this conversation's id. In Claude Code, run `echo $CLAUDE_CODE_SESSION_ID`. In Codex, run `echo $CODEX_THREAD_ID`.
5. Set `message` to the id of my answer if you can see one. Otherwise use the time of my answer. Do not make up an id.
6. If the answer replaces an earlier ruling, pass that ruling's id in `supersedes`.
7. Call `rulings_record`.

Do not record:

- One-time approvals: merge this PR, delete this branch, deploy now, close this issue.
- Choices that only matter inside the current task: refactor order, a variable name, wording you will revise in the same change.
