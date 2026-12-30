# Live voice, Mac side, end to end

Runs the real gateway against the stand-in GPT-Live server and a real Claude process, with a fake phone on real sockets.

```
node scripts/voice-proto/e2e-desktop/run.cjs                 all scenarios, 11 Claude turns, about two minutes
node scripts/voice-proto/e2e-desktop/run.cjs --fake-claude   checks this script itself, no Claude turn
```

| option | does |
|---|---|
| `--only 3,4` | runs only these scenarios; the evidence file goes to the temp folder |
| `--no-build` | reuses `.dist-scoped/WP-22` |
| `--verbose` | also lists the checks that passed |

| variable | default |
|---|---|
| `E2E_FAKE_PORT` | 47890 (must be free) |
| `E2E_OUT` | `.dist-scoped/WP-22`, the build to test |
| `E2E_PEER_DIR` | the scratch peer folder |
| `E2E_EVIDENCE_DIR` | the plan's `evidence/` folder |
| `CLAUDE_BIN` | `claude` |

Scenarios: 1 Polish · 2 English · 3 long job becomes a task · 4 interrupt while a tool runs · 5 typed · 8 revoke during an answer (runs before 6, in the same session) · 6 silence · 7 no key · 9 the user talks on while a lookup runs · 10 the voice link drops and comes back.

- Exit code 0 means every check passed. Timings are reported, never judged: they depend on the load, which is printed beside them.
- A full run writes `desktop-e2e.json` with every check, what was spoken, the timings and the gateway log.
- A 17th Claude message in one run is refused.
- It uses its own temp userData and a free port, and never contacts OpenAI or the live app.
- The spoken task is not really started: the app's `spawn` is a fake that records the request.
- For typed input the script sends the delegation itself, where the real voice model would decide to.
