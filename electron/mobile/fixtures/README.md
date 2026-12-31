# Mobile gateway test fixtures

All content here is SYNTHETIC. No real transcript, job file or tailnet was copied. The shapes match what Claude Code 2.1.x, the `claude` job-state files and `tailscale status --json` / `tailscale serve status --json` really write.

## transcript-sample.jsonl (21 lines, no trailing newline)
1. `last-prompt` bookkeeping entry: must be skipped.
2. `attachment` (SessionStart hook output): must be skipped.
3. User prompt with STRING content: `user.text`.
4. Injected skill text (`isMeta: true`, `turnCompanion: true`): must be hidden.
5. `api-request`: must be skipped.
6. `api-request-blob` carrying a system-reminder: must be skipped.
7. Assistant `thinking` part: `thinking`.
8. Assistant `text` part: `assistant.text`.
9. Assistant `tool_use` Bash with `description`: `tool_use`, summary like "Bash: npm test".
10. User `tool_result` with STRING content: `tool_result`.
11. Assistant `tool_use` Read with `file_path`: `tool_use`.
12. User `tool_result` with ARRAY content over 3000 chars: `tool_result` with `truncated: true`.
13. Sidechain assistant text: `subagent` / `sidechain: true`.
14. Sidechain user tool_result: sidechain handling.
15. `system` / `turn_duration`: must be skipped.
16. `queue-operation` with a task-notification: must be skipped.
17. `file-history-snapshot`: must be skipped.
18. User text ARRAY, not meta (a typed answer): `user.text`.
19. Final assistant text with `<spoken>` and `<needs>` tags: outcome extraction.
20. `cost-state`: must be skipped.
21. First 60 chars of line 8 with no newline: a half-written entry the readers must ignore (and not count in `end`).

## machine-messages.json (24 cases)
Input text and the expected `classifyUserText` result, shared with the Android tests. A verbatim copy of the contract: do not edit.

## transcript-machine.jsonl (14 lines, ends with a newline)
1. User prompt with STRING content: `user.text`.
2. One user turn with three `<teammate-message>` blocks (idle with a result, plain text, bare idle): three `machine` entries, ids `m2:0`, `m2:0.1`, `m2:0.2`.
3. `queued_command` attachment, human origin, STRING prompt (typed while the agent was busy): `user.text`.
4. `queued_command`, human origin, ARRAY prompt with an image: `user.text` "match this picture\n[image]".
5. `queued_command` from a memory observer (`unclassified`, `isMeta: true`): must be skipped.
6. `queued_command` with a task notification: `notice` carrying `machine`.
7. `queued_command` from a peer, cross-session markup: `machine`.
8. `queued_command` from a peer, plain words: must be skipped (only machine results are kept).
9. `attachment` of another type: must be skipped.
10. Sidechain `queued_command`: must be skipped.
11. User line with `isCompactSummary: true` and no telltale text: `machine` of type `compact`.
12. Empty local command output: must be skipped.
13. Interrupted turn: `machine` of type `interrupt`.
14. Assistant text: `assistant.text`.

## Job state
- `state-working.json`: working, active tempo, two in-flight tasks.
- `state-blocked.json`: blocked tempo with `needs`, `suggestedReply` and one question with two options.
- `state-done.json`: done with an output result.
- `timeline.jsonl`: 25 lines, increasing timestamps; the last three details are distinct ("Running the test suite", "Writing the summary report", "Waiting for review") for tail-20 tests.

## Tailscale
- `tailscale-status.json`: running backend, DNS name `home-hub.tail1234.ts.net.`, owner login `someone@gmail.com`.
- `tailscale-serve-status.json`: HTTPS on 8443 proxying `/` to `http://127.0.0.1:47820`.
