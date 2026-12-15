#!/bin/sh
# SessionStart hook of the cage plugin: the rules for the agent, and how to run cage here,
# when the repository has cage projects. Its output is added to the session's context.
# It also hands the hook's input to `cage gate` for each project, which records where the
# session started (then the Stop gate blocks only on errors the session brings in); that
# run prints nothing here: its output and errors are dropped, and it never fails the hook. A cage
# without --session-start (1.0.x) refuses it at once as a usage error instead of running a check.
set -u
. "$(dirname -- "$0")/common.sh"

input=$(cat)
projects=$(cage_projects)
[ -n "$projects" ] || exit 0

# Only a session-start input: anything else would make `cage gate` run the whole check here.
case $input in
*'"SessionStart"'*)
  while IFS= read -r project; do
    command=$(cage_command "$project")
    # $command is word-split on purpose: it may be `npx --yes cage-ts@x` or a CAGE_BIN with arguments.
    printf '%s' "$input" | $command gate --root "$project" --session-start >/dev/null 2>&1 || :
  done <<PROJECTS
$projects
PROJECTS
  ;;
esac

cat "$plugin/rules.md"
printf '\nCage projects in this repository, and the command that runs cage for each (run it from the project directory, or add `--root <project>`):\n'
while IFS= read -r project; do
  printf -- '- %s: `%s`\n' "$project" "$(cage_command "$project")"
done <<PROJECTS
$projects
PROJECTS
