#!/bin/sh
# PreToolUse and PostToolUse hook of the cage plugin for the agent's file tools: `cage change hook` for every cage
# project in the repository. Before a write it may refuse code whose module's active promise changed without a design
# analysis, or name the project's Golden example; after a design write it says what went stale. A refusal from any
# project wins; otherwise the first project with something to say is shown. It never fails the tool: a project whose
# cage cannot run (an older one without `change`) says nothing.
set -u
. "$(dirname -- "$0")/common.sh"

input=$(cat)
projects=$(cage_projects)
[ -n "$projects" ] || exit 0

first=
while IFS= read -r project; do
  command=$(cage_command "$project")
  # $command is word-split on purpose: it may be `npx --yes cage-ts@x` or a CAGE_BIN with arguments.
  answer=$(printf '%s' "$input" | $command change hook --root "$project" 2>/dev/null) || answer=
  case $answer in
  *'"permissionDecision":"deny"'*)
    printf '%s\n' "$answer"
    exit 0
    ;;
  ?*) [ -n "$first" ] || first=$answer ;;
  esac
done <<PROJECTS
$projects
PROJECTS

[ -z "$first" ] || printf '%s\n' "$first"
exit 0
