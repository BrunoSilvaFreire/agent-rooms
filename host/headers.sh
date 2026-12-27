#!/bin/sh
# Prints the gateway's Authorization header as JSON, for programs that ask a command for MCP headers.
printf '{"Authorization": "Bearer %s"}\n' "$(cat "$HOME/.config/agents-gateway/host-key")"
