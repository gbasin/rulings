# Regenerate with: vhs demo/demo.tape   (needs `rulings` on PATH; run from the repo root)
Output demo/demo.gif

Set Shell bash
Set FontSize 16
Set Width 1180
Set Height 660
Set Padding 24
Set TypingSpeed 35ms
Set Theme "Catppuccin Mocha"

Hide
Type `export DEMO_DIR="${DEMO_DIR:-${TMPDIR:-/tmp}/rulings-demo}" PS1='$ ' && demo/seed.sh "$DEMO_DIR" && cd "$DEMO_DIR" && clear`
Enter
Sleep 6s
Show

Type "# The decider answers once. The agent records the exact words."
Enter
Type "rulings record decision.json --no-push 2>/dev/null"
Enter
Sleep 3s

Type "# Weeks later another agent is about to ask a question. It searches first."
Enter
Type `rulings search "can I add Pinecone for retrieval?"`
Enter
Sleep 9s

Hide
Type "clear"
Enter
Show

Type "# Rulings are append-only. Rewrite one and the check refuses."
Enter
Type "perl -pi -e 's/Postgres only/Postgres or Pinecone/' rulings/r-20260108-*.md"
Enter
Sleep 1s
Type "rulings check"
Enter
Sleep 6s
