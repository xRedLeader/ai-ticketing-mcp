#!/bin/sh
set -eu
if [ "${1:-}" = watch ]; then
  if ! codex --no-daemon login status 2>&1 | grep -qi '^Logged in using ChatGPT'; then
    echo 'Waiting for the operator to sign in to Codex with ChatGPT.' >&2
    until codex --no-daemon login status 2>&1 | grep -qi '^Logged in using ChatGPT'; do sleep 15; done
  fi
  set -- --config /etc/ticketing-review.json
  echo "$$" >/tmp/review-host.pid
fi
exec node /app/examples/review-dispatch-host.mjs "$@"
