# Voice prototype probes

Two scripts that measure what the voice prototype depends on. Neither is part of the app.
Results are also saved as JSON (and WAV) in
`/Users/iij/.claude/plan-and-execute/AgentsFlow-voice-prototype/evidence/`
(override with `PROBE_EVIDENCE_DIR`).

## brain-probe.cjs: how fast headless Claude answers

    node scripts/voice-proto/probe/brain-probe.cjs              # sends 12 short turns (subscription)
    node scripts/voice-proto/probe/brain-probe.cjs --boot-only  # sends none

Prints boot and first-text times per model and configuration, what happens to a second
stdin line, an interrupt and a SIGTERM followed by `--resume`, and a recommended model.
The 12-turn cap does not cover every cell: `-` means not measured. Each first-text number
is one sample, so machine load moves it a lot. Check `uptime` before comparing.
Latency runs in the LISA folder without saving sessions; the behaviour tests run in the
scratch peer and leave one short session there.

## live-probe.cjs: one short real GPT-Live session

    node scripts/voice-proto/probe/live-probe.cjs

Reads `OPENAI_API_KEY` from the LISA `.env.local` itself and never prints it. Without credit
it prints `BLOCKED insufficient_quota` and exits 0. With credit it speaks one Polish and one
English request (macOS voices Zosia and Samantha), returns a canned backend result for each
and prints a PASS/FAIL table. The session is closed after 580 s at the latest (about $0.50);
a normal run should take one to two minutes.

`PROBE_LIVE_BASE=http://127.0.0.1:<port>` points it at a stand-in server; the real key is
not read in that mode.
