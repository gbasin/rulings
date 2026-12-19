## Decisions

Standing decisions live in the rulings ledger. Use the `rulings_*` tools.

Before you ask me to decide something:

1. Call `rulings_search` with the subject of the question.
2. If a ruling in force answers it, follow it and tell me which ruling id you used. Do not ask again.
3. If rulings conflict, or the closest one only partly applies, show me the ids and ask.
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
