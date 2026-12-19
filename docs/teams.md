# Teams and integrity

## Share decisions with your team

Give your agents access to the same Git repository.

If the repository has an `origin` remote, `rulings record` commits and pushes the current branch. If another writer has pushed first, it fetches their changes, rebases and retries. If the push fails, the local commit remains.

With no `origin` remote, `rulings record` commits locally. Use `--no-push` to skip the push when a remote exists.

Team use has no access control yet. The `decider` field is whatever the recording agent writes. Anyone who can push can record a ruling. Search and `rulings audit` show rulings that are already flagged as conflicting. They do not detect a new contradiction on their own.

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
