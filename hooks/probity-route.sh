#!/bin/bash
# agent-skills Probity router (PreToolUse). See probity-route.mjs.
exec node "$(dirname "$0")/probity-route.mjs"
