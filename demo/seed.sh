#!/bin/sh
# Builds the throwaway repository used by demo.tape. Usage: demo/seed.sh <dir>
set -eu
dir="$1"
rm -rf "$dir" && mkdir -p "$dir" && cd "$dir"
git init -q -b main
git config user.name "Demo" && git config user.email "demo@example.com"
rulings init . --no-model >/dev/null
git add .gitignore && git commit -qm "Initialize rulings"

rec() { # date, words, question, rejected option
  printf '{"date":"%s","decider":"Alice","session":"demo","message":"m-%s","kind":"picked","words":"%s","question":"%s","options":[{"label":"%s","picked":true},{"label":"%s"}]}' \
    "$1" "$1" "$2" "$3" "$2" "$4" | rulings record - --no-push >/dev/null 2>&1
}
rec 2026-01-08 "Postgres only. No second datastore until we outgrow it" "Which database do we build on?" "Add Redis for queues now"
rec 2026-01-12 "Errors go to the user in plain words, never a stack trace" "How should the CLI report failures?" "Print the raw exception"
rec 2026-01-20 "Squash merge, one commit per pull request" "How do we merge pull requests?" "Merge commits"
rec 2026-02-03 "Ship dark mode after launch, not before" "Is dark mode in the launch scope?" "Block launch on dark mode"

cat > decision.json <<'JSON'
{
  "date": "2026-02-10",
  "decider": "Alice",
  "session": "demo",
  "message": "m-42",
  "kind": "picked",
  "words": "Search runs locally by default. No API key to get started",
  "question": "Should search need a hosted service?",
  "options": [
    { "label": "Search runs locally by default. No API key to get started", "picked": true },
    { "label": "Require a hosted vector database" }
  ]
}
JSON
