# Live voice, phone side, end to end

Runs the real phone app on the emulator against a real, isolated Peers Flow, the stand-in GPT-Live server, a real WebRTC peer and real Claude.

```
scripts/voice-proto/e2e-phone/run.sh                 everything, then stops all it started
scripts/voice-proto/e2e-phone/run.sh --keep "a b"    only these steps; leaves everything running for a closer look
scripts/voice-proto/e2e-phone/run.sh stop            stops what --keep left running
```

Build the app first: `cd android && PEERSFLOW_SKIP_REAL=1 ./gw assembleDebug`. The script does not build it, it installs what is there.

| file | does |
|---|---|
| `run.sh` | starts everything, runs the steps, prints PASS or FAIL per step, exit 0 when all pass |
| `launch.cjs` | the isolated app: `seed`, `start [--no-key]`, `stop` (also its Codex servers), `kill` (acts out a crash) |
| `answerer.py` | the voice service's half of the call: answers the offer, sends a tone on request, counts what arrives; `--self-test` checks it without a phone |

| step | proves |
|---|---|
| `settings` | the voice rows of Settings at text size 1.0 and 1.3 (screenshots, to be looked at) |
| `a` | Home button to "Listening", audio packets and the data channel at the peer, a tone shows as "LISA is speaking" |
| `b` | in steady noise, a request shows captions and "Working", then Claude's answer |
| `c` | mute, unmute; End closes the provider session and the voice link |
| `wake` | with the wake word listening, a live call and then classic Hi LISA get the microphone, and the wake word gets it back (`dumpsys audio`); prints, but does not fail on, the wake word listening under an open classic card |
| `crash` | the Mac app dies mid-call: the phone hangs up by itself |
| `restart` | the Mac app restarts mid-call and no longer knows the session: the phone hangs up |
| `quit` | Peers Flow is quit mid-call: the Mac closes the provider session, the phone hangs up at once and opens classic Hi LISA |
| `d` | without a key, classic Hi LISA opens and names the reason |
| `e` | classic typed Hi LISA: a chat starts, the card closes, the reply reaches the phone |

- Steps run in that order. `b` and `c` need the call that `a` opened.
- Ports: 47842 and 47852 (isolated app), 47890 (stand-in), 47891 (peer). All must be free.
- Needs the emulator `peersflow_api34` to be off: the script boots it itself and refuses one it did not start.
- No sound is played and the Mac's microphone is not used. The emulator has a dead DNS server, so nothing can reach OpenAI. Its Wi-Fi is off during a run: without internet Android drops it, and that ends a call.
- Working files and logs: `.dist-scoped/e2e` (git-ignored). Screenshots `wp31-*.png`: the plan's `evidence/` folder.
- Each full run costs two short Claude turns and stops the test chat it started.
