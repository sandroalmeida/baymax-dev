# Recorded harness event streams

One short real run of each CLI, recorded on 2026-10-06 in an empty temporary Git repository with
the prompt "Run the shell command `echo baymax-sample` …, then reply with the single word DONE."

| File | CLI | Command |
|---|---|---|
| `claude-stream.jsonl` | `claude` 2.1.291 (Claude Code) | `claude --model claude-haiku-4-5-20251001 --output-format stream-json --verbose -p <prompt>` |
| `codex-exec.jsonl` | `codex-cli` 0.159.3 | `codex exec --json <prompt>` |

The lines are what each CLI printed, in order, one JSON object per line. Before committing, the
recordings were stripped of what they say about the machine and the account:

- the session and thread IDs are replaced by fixed placeholders;
- Claude's `init` event keeps only its scalar fields (the tool, MCP server, plugin, skill, agent and
  slash-command lists, the memory and socket paths and the API-key source are removed) and its `cwd`
  is replaced by `/tmp/baymax-sample`;
- Claude's `rate_limit_event` keeps only its `status`;
- request and message IDs, thinking signatures, `wire_tool_inputs`, `modelUsage`, `subagent_stats` and
  `permission_denials` are removed.

Every event type, and every field the parsers read, is as recorded. The tests add a malformed line
and an event of an unknown type themselves, so these files stay pure recordings.
