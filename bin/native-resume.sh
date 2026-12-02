#!/bin/sh
# Runs one recovered program, then leaves the terminal's shell in its place:
#   native-resume.sh EXIT_FILE LABEL COUNT SHELL... PROGRAM...
# The first COUNT words after COUNT are the shell command. Herdr Core closes a
# terminal whose program exits with a code. A recovered program that fails at
# once would therefore close its tab and hide the failure. This keeps the tab,
# shows the exit code and records it for the recorder. It never runs the
# program a second time.
exit_file=$1
label=$2
count=$3
shift 3
# Ctrl+C must reach the program without ending this script.
trap : INT
( shift "$count"; exec "$@" )
code=$?
trap - INT
printf '%s %s\n' "$$" "$code" > "$exit_file.tmp" 2>/dev/null && mv -f "$exit_file.tmp" "$exit_file" 2>/dev/null
if [ "$code" -ne 0 ]; then
  printf '\nHerdr recovery: %s ended with exit code %s. Its saved target is kept.\n' "$label" "$code" >&2
fi
total=$#
index=0
while [ "$index" -lt "$total" ]; do
  word=$1
  shift
  if [ "$index" -lt "$count" ]; then set -- "$@" "$word"; fi
  index=$((index + 1))
done
exec "$@"
