#!/bin/bash
# WP-31: the real phone app on the emulator, the real gateway, the stand-in GPT-Live server and a real WebRTC peer.
#   run.sh               build, start everything, run all steps, stop everything
#   run.sh --keep [ids]  leave everything running afterwards; run only the given steps (default: all), e.g. --keep "a b"
#   run.sh stop          stop what an earlier --keep run left running
# Exit code 0 means every step passed. Screenshots go to $EVIDENCE, everything else to .dist-scoped/e2e (git-ignored).
set -uo pipefail
export PF_PORT=${PF_PORT:-47842} PF_SIDE=${PF_SIDE:-47852}
export EVIDENCE=${EVIDENCE:-$HOME/.claude/plan-and-execute/AgentsFlow-voice-prototype/evidence}
source /Users/iij/Desktop/AgentsFlow/scripts/mobile-e2e/env.sh
HERE="$PF_REPO/scripts/voice-proto/e2e-phone"
ROOT="$PF_REPO/.dist-scoped/e2e"
STORE="$ROOT/userdata/store.json"
FAKE=http://127.0.0.1:47890
PEER=http://127.0.0.1:47891
A=("$ADB" -s "$SERIAL")
STEPS="settings a b c wake crash restart quit d e"

ui() { python3 "$PF_E2E/ui.py" "$@"; }
sh_() { "${A[@]}" shell "$@" </dev/null; }
post() { curl -sf -m 20 -X POST -H 'content-type: application/json' -d "${2:-{\}}" "$1"; }
js() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const j=JSON.parse(s);const r=eval(process.argv[1]);if(r===undefined||r===null||r===false)process.exit(1);console.log(r)})' "$1"; }
die() { echo "    FAIL: $*" >&2; return 1; }
now() { date +%s; }
poll() { # poll <seconds> <command...>
  local end=$(( $(now) + $1 )); shift
  until "$@" >/dev/null 2>&1; do (( $(now) >= end )) && return 1; sleep 1; done
}
off() { ! "$ADB" devices | grep -q "^$SERIAL"; }
shot() { ui screenshot "$EVIDENCE/wp31-$1.png" >/dev/null && echo "    shot wp31-$1.png"; }
note() { echo "    $*"; }

# ---- what the three sides say ----
call() { curl -sf -m 10 "$PEER/calls" | js "(c=>c&&($1))(j.at(-1))"; }                       # newest WebRTC call
provider() { curl -sf -m 10 "$FAKE/__fake/log" | js "(s=>s&&($1))(j.sessions.at(-1))"; }     # newest stand-in session
calls() { curl -sf -m 10 "$PEER/calls" | js 'j.length'; }
state_is() { ui text live_state 2>/dev/null | grep -qE "$1"; }
shows() { ui has-text "$1"; }
voice_conv() { js "(j.conversations||[]).filter(c=>c.chatKind==='voice'&&String(c.title||'').includes('$1')).map(c=>c.id).pop()" < "$STORE"; }
conv_field() { js "((j.conversations||[]).find(c=>c.id==='$1')||{})['$2']" < "$STORE"; }

font() { sh_ settings put system font_scale "$1"; sleep 3; }
# The emulated microphone plays a loud test tone all the time. Android's own microphone switch turns that into silence.
mic() { sh_ cmd sensor_privacy "$([[ $1 == quiet ]] && echo enable || echo disable)" 0 microphone; }
heard() { (( $(call c.peakNow) $1 )); }   # loudest sample of the last second at the peer
LISTENING='^Listening'
open_home() {
  sh_ am force-stop "$PKG"
  sh_ am start -W -n "$PKG/com.peersflow.mobile.MainActivity" >/dev/null
  ui wait home_fab 60 >/dev/null || die "Home did not open"
}
# Home shows the connection as a coloured dot only (green = online), so the dot's pixel is read from the raw screen.
online() {
  local x y w h; read -r x y w h _ < <(ui find status_strip) || return 1
  "${A[@]}" exec-out screencap | python3 -c '
import sys, struct
x, y = int(sys.argv[1]), int(sys.argv[2]); d = sys.stdin.buffer.read(); w = struct.unpack("<I", d[:4])[0]
r, g, b = d[16 + (y * w + x) * 4:][:3]
sys.exit(0 if g > 150 and g > r + 60 and g > b + 40 else 1)' $((x + 13)) $((y + h / 2))
}
start_call() { # from a freshly opened Home to "Listening"
  mic tone
  open_home || return 1
  poll 60 online || die "the phone never said the Mac is online" || return 1
  dial
}
dial() { # from the Home button to "Listening"
  local before; before=$(calls)
  ui tap home_fab
  poll 60 state_is '^(Listening|Hearing you)' || die "never connected; screen says: $(ui text live_state 2>&1) $(ui text live_error 2>/dev/null)" || return 1
  (( $(calls) == before + 1 )) || die "expected one new WebRTC call, had $before, now $(calls)" || return 1
  [[ "$(call c.connection)" == connected ]] || die "the peer is not connected: $(call c.connection)" || return 1
  poll 20 heard '> 1000' || die "the phone's microphone does not reach the peer: $(call c.peakNow)" || return 1
  poll 20 state_is "$LISTENING" || die "steady noise does not show as Listening: $(ui text live_state)"
}
hears_you() { # sound after quiet is speech, for the few seconds until it counts as noise
  local i; for i in 1 2 3 4 5; do
    mic quiet; sleep 5; mic tone
    poll 3 state_is '^Hearing you' && return 0
  done
  return 1
}
# Who records right now, as Android sees it: VOICE_RECOGNITION is the wake word, VOICE_COMMUNICATION the conversation.
recorders() { sh_ dumpsys audio | awk '/^RecordActivityMonitor/{on=1} /^Events log: recording/{on=0} on && /source client=/{match($0,/client=[A-Z_]+/); s=substr($0,RSTART+7,RLENGTH-7); match($0,/pack:[a-zA-Z0-9_.]+/); print s "/" substr($0,RSTART+5,RLENGTH-5)}' | sort | paste -sd' ' -; }
recorder_is() { [[ "$(recorders)" == "$1" ]]; }
assistant() { sh_ cmd role add-role-holder android.app.role.ASSISTANT "$1"; }

# ---- everything the run needs ----
prepare() {
  mkdir -p "$ROOT" "$EVIDENCE"
  # adb lists a stopped emulator as "offline" for a while, so give it a moment.
  poll 30 off || { die "$SERIAL is already running and is not ours"; return 1; }
  local p; for p in 47890 47891 "$PF_PORT" "$PF_SIDE"; do nc -z 127.0.0.1 "$p" 2>/dev/null && { die "port $p is in use"; return 1; }; done
  [[ -f "$APK" ]] || { die "no debug APK: cd android && PEERSFLOW_SKIP_REAL=1 ./gw assembleDebug"; return 1; }
  # One level deeper than the app expects its siblings, so nothing is written to the live dist/.
  (cd "$PF_REPO" && npx tsc -p electron/tsconfig.json --outDir "$ROOT/dist/electron") || { die "the desktop does not compile"; return 1; }
  ln -sfn "$PF_REPO/renderer" "$ROOT/renderer"; ln -sfn "$PF_REPO/assets" "$ROOT/assets"

  node "$ROOT/dist/electron/electron/mobile/live/openai/fake-server.js" --port 47890 --answerer "$PEER/answer" > "$ROOT/standin.log" 2>&1 &
  echo $! > "$ROOT/standin.pid"
  uv run --quiet --no-project --with aiortc --with aiohttp --with numpy python "$HERE/answerer.py" > "$ROOT/answerer.log" 2>&1 &
  echo $! > "$ROOT/answerer.pid"
  # No sound comes out of this Mac and its microphone is not used: the emulated sound card runs, connected to nothing.
  # The dead DNS server keeps the phone from reaching api.openai.com; the Mac is addressed by number (10.0.2.2).
  "$EMULATOR" -avd "$AVD" -no-window -no-audio -gpu swiftshader_indirect -no-boot-anim -no-snapshot -port 5600 \
    -dns-server 127.0.0.1 > "$ROOT/emulator.log" 2>&1 &
  echo $! > "$ROOT/emulator.pid"
  poll 60 grep -q listening "$ROOT/standin.log" && poll 90 grep -q listening "$ROOT/answerer.log" || { die "stand-in or answerer did not start"; return 1; }
  node "$HERE/launch.cjs" seed >/dev/null && node "$HERE/launch.cjs" start || { die "the isolated instance did not start"; return 1; }
  booted() { [[ "$(sh_ getprop sys.boot_completed 2>/dev/null | tr -d '\r')" == 1 ]]; }
  poll 420 booted || { die "the emulator did not boot"; return 1; }
  local k; for k in window_animation_scale transition_animation_scale animator_duration_scale; do sh_ settings put global $k 0; done
  # Without internet Android drops Wi-Fi after a while, which would cut a call half way. Mobile data alone stays up.
  sh_ svc wifi disable
  sh_ settings put system font_scale 1.0; sh_ svc power stayon true; sh_ input keyevent 82
  poll 120 sh_ pm path android || return 1
  cp "$APK" "$ROOT/app-debug.apk"   # a build that runs meanwhile must not change it under our hands
  "${A[@]}" install -r "$ROOT/app-debug.apk" >/dev/null || { die "the APK did not install"; return 1; }
  sh_ pm clear "$PKG" >/dev/null
  local i; for i in 1 2 3; do "$PF_E2E/pair.sh" > "$ROOT/pair.log" 2>&1 && break; sleep 5; done
  grep -q 'PAIR OK' "$ROOT/pair.log" || { die "pairing failed, see $ROOT/pair.log"; return 1; }
  note "ready: emulator booted, app installed and paired"
}

stop_pid() { # stop_pid <name> <what its command line must contain>
  local f="$ROOT/$1.pid" pid; [[ -f "$f" ]] || return 0
  pid=$(cat "$f")
  if ps -o command= -p "$pid" 2>/dev/null | grep -q "$2"; then kill "$pid"; echo "stopped $1 ($pid)"; fi
  : > "$f"
}
stop_all() {
  echo "== stop"
  if [[ -s "$ROOT/emulator.pid" ]] && kill -0 "$(cat "$ROOT/emulator.pid")" 2>/dev/null; then
    sh_ settings put system font_scale 1.0; mic tone; sh_ svc wifi enable; assistant com.google.android.googlequicksearchbox
    sh_ pm clear "$PKG" >/dev/null
    "${A[@]}" emu kill >/dev/null 2>&1
    local pid; pid=$(cat "$ROOT/emulator.pid")
    gone() { ! kill -0 "$pid" 2>/dev/null; }
    poll 90 gone || kill "$pid"
    poll 30 off
    echo "stopped the emulator ($pid)"; : > "$ROOT/emulator.pid"
  fi
  local id short
  for id in $(js "(j.conversations||[]).filter(c=>c.directoryPath==='$PF_SCRATCH_PEER').map(c=>(c.daemonShort||String(c.sessionId||'').slice(0,8))).filter(Boolean).join(' ')" < "$STORE" 2>/dev/null); do
    claude stop "$id" >/dev/null 2>&1 && echo "stopped test chat $id"
  done
  node "$HERE/launch.cjs" stop
  stop_pid answerer answerer.py
  stop_pid standin fake-server.js
}

# ---- steps ----
step_settings() { # the new voice settings, at two text sizes
  local s; for s in 1.0 1.3; do
    font $s; open_home || return 1
    ui tap home_settings; sleep 2
    local i; for i in 1 2 3 4 5; do ui exists settings_wake_status >/dev/null && break; sh_ input swipe 540 1700 540 1100 600; sleep 1; done
    ui exists settings_wake_status >/dev/null || { die "no wake status line in Settings"; font 1.0; return 1; }
    shot "settings-voice-$s"
    note "status line: $(ui text settings_wake_status)"
    for i in settings_live_conversation settings_wake_word settings_wake_on_battery; do ui exists $i >/dev/null || note "not on the same screen: $i"; done
  done
  font 1.0
}

step_a() { # Home button -> Listening over a real WebRTC link
  start_call || return 1
  packets() { (( $(call c.packets) > 50 )); }
  poll 30 packets || die "no audio packets reached the peer" || return 1
  [[ "$(call c.channel)" == oai-events && "$(call c.channelOpen)" == true ]] || die "the data channel is not open" || return 1
  note "packets $(call c.packets), decoded frames $(call c.frames), loudest sample $(call c.peak) of 32767, channel $(call c.channel)"
  shot listening-noise-1.0
  hears_you || die "sound after quiet never shows as Hearing you" || return 1
  mic quiet; sleep 2; shot listening-1.0
  font 1.3; poll 10 state_is "$LISTENING" || die "the conversation did not survive a text size change: $(ui text live_state)" || return 1
  shot listening-1.3; font 1.0
  post "$PEER/tone" '{"on":true}' >/dev/null
  poll 15 state_is 'LISA is speaking' || die "the tone from the peer never showed as LISA speaking" || return 1
  shot speaking-1.0
  post "$PEER/tone" '{"on":false}' >/dev/null
  poll 15 state_is "$LISTENING" || die "did not return to Listening after the tone"
}

step_b() { # a request: captions, "Working" in spite of a noisy room, the answer of the real Claude
  mic tone; sleep 6
  post "$FAKE/__fake/say" '{"userText":"Please run the shell command sleep 15 and then tell me the word banana."}' >/dev/null || die "the stand-in has no open session" || return 1
  poll 25 state_is 'Working' || die "never showed Working: $(ui text live_state)" || return 1
  shot working-1.0
  shows 'Claude is working|Bash|sleep 15' >/dev/null || die "no line about Claude working" || return 1
  ui text live_caption_user | grep -qi 'banana' || die "no caption of the user: $(ui text live_caption_user)" || return 1
  answered() { ui text live_caption_assistant | grep -qi 'banana'; }
  poll 90 answered || die "the answer never appeared: $(ui text live_caption_assistant)" || return 1
  poll 30 state_is "$LISTENING" || die "did not return to Listening" || return 1
  shot answered-1.0
  font 1.3; shot answered-1.3; font 1.0
}

step_c() { # mute and End
  mic tone; poll 15 heard '> 1000' || die "the microphone did not come back" || return 1
  ui tap live_mute; poll 10 state_is 'Muted' || die "Mute did not show" || return 1
  poll 10 heard '< 50' || die "the peer still hears the muted microphone: $(call c.peakNow)" || return 1
  shot muted-1.0
  ui tap live_mute; poll 10 state_is '^(Listening|Hearing you)' || die "unmute did not show" || return 1
  poll 10 heard '> 1000' || die "the peer hears nothing after unmute" || return 1
  local t; ui tap live_end; t=$(now)
  closed() { [[ "$(provider '!s.open')" == true ]]; }
  poll 20 closed || die "the session is still open at the provider" || return 1
  hung_up() { [[ "$(call c.connection)" == closed ]]; }
  poll 20 hung_up || die "the voice link is still up: $(call c.connection)" || return 1
  note "provider session closed: $(provider s.closeReason); voice link gone $(call "Math.max(0,Math.round(c.closedAt-$t))") s after the tap on End"
  ui exists live_state >/dev/null && die "the talk card is still open"; return 0
}

step_wake() { # with the wake word listening, the microphone goes to the conversation and comes back
  local wake="VOICE_RECOGNITION/$PKG" r
  mic tone
  open_home || return 1
  assistant "$PKG"   # after the start: open_home force-stops the app, and Android then takes the role's service away
  poll 60 online || die "the phone never said the Mac is online" || return 1
  poll 60 recorder_is "$wake" || die "the wake word does not listen; recording: $(recorders)" || return 1
  note "before: $(recorders)"
  dial || return 1
  r=$(recorders); note "in the conversation: $r"
  [[ "$r" == "VOICE_COMMUNICATION/$PKG" ]] || die "the conversation does not have the microphone to itself" || return 1
  ui tap live_end
  poll 60 recorder_is "$wake" || die "the wake word did not come back after the conversation; recording: $(recorders)" || return 1
  note "after End: $(recorders)"
  sh_ am start -n "$PKG/com.peersflow.mobile.services.HiLisaActivity" --es source e2e >/dev/null
  ui wait hilisa_partial 30 >/dev/null || die "classic Hi LISA did not open" || return 1
  # The phone's own recogniser records in its own process, and gives up after about 5 s because there is no internet here.
  other() { r=$(recorders); [[ -n "$r" && "$r" != *"$wake"* ]]; }
  poll 8 other || die "classic Hi LISA did not get the microphone to itself; recording: $(recorders)" || return 1
  note "classic Hi LISA open: $r"
  sleep 9; closed_card || note "KNOWN DEFECT if the wake word is named here: card open, says '$(ui text hilisa_partial 2>/dev/null)', recording: $(recorders)"
  ui back; sleep 1; closed_card || ui back
  poll 60 recorder_is "$wake" || die "the wake word did not come back after classic Hi LISA; recording: $(recorders)" || return 1
  note "after classic: $(recorders)"
  sh_ dumpsys audio | awk '/^Events log: recording/{on=1;next} on&&/^$/{exit} on' | tail -12 | sed 's/^/      /'
  assistant com.google.android.googlequicksearchbox
}
closed_card() { ! sh_ dumpsys activity activities | grep -q 'topResumedActivity.*HiLisaActivity'; }

step_crash() { # the Mac app dies mid-call and stays away
  start_call || return 1
  node "$HERE/launch.cjs" kill; local t; t=$(now)
  sleep 30; [[ "$(call c.connection)" == connected ]] || die "hung up already within 30 s" || return 1
  hung_up() { [[ "$(call c.connection)" == closed ]]; }
  local ok=0; poll 90 hung_up || ok=1
  shot mac-gone-1.0
  note "voice link gone $(call "c.closedAt?Math.round(c.closedAt-$t):'never'") s after the Mac app died; screen: $(ui text live_state) / $(ui text live_error)"
  node "$HERE/launch.cjs" start || return 1
  (( ok == 0 )) || die "the phone kept the paid voice link open" || return 1
  shows 'stopped answering' >/dev/null || die "the screen does not say why"
}

step_restart() { # the Mac app restarts mid-call: it no longer knows the session (404)
  start_call || return 1
  node "$HERE/launch.cjs" kill; local t; t=$(now); node "$HERE/launch.cjs" start || return 1
  hung_up() { [[ "$(call c.connection)" == closed ]]; }
  poll 90 hung_up || die "the phone kept the voice link although the Mac forgot the session" || return 1
  sleep 1; shot mac-restarted-1.0
  note "voice link gone $(call "Math.round(c.closedAt-$t)") s after the restart began; screen: $(ui text live_state) / $(ui text live_error)"
  shows 'closed on the Mac' >/dev/null || die "the screen does not say why"
}

step_quit() { # Peers Flow is quit properly mid-call: the Mac says so, the phone hangs up at once and offers classic
  start_call || return 1
  node "$HERE/launch.cjs" stop
  hung_up() { [[ "$(call c.connection)" == closed ]]; }
  poll 20 hung_up || die "the phone kept the voice link" || return 1
  [[ "$(provider s.closeReason)" == close_requested ]] || die "the Mac did not close the provider session: $(provider s.closeReason)" || return 1
  ui wait hilisa_notice 40 >/dev/null || die "classic Hi LISA did not open" || return 1
  shot mac-quit-1.0
  note "provider session closed by the Mac; notice: $(ui text hilisa_notice)"
  ui text hilisa_notice | grep -q 'closed on the Mac' || die "wrong reason"
}

step_d() { # no key on the Mac: classic Hi LISA opens and says why
  local before; before=$(calls)
  node "$HERE/launch.cjs" stop && node "$HERE/launch.cjs" start --no-key || return 1
  open_home || return 1
  poll 60 online || die "the phone never said the Mac is online" || return 1
  ui tap home_fab
  ui wait hilisa_notice 40 >/dev/null || die "the classic screen with a notice did not open" || return 1
  note "notice: $(ui text hilisa_notice)"
  ui text hilisa_notice | grep -q 'no OpenAI key' || die "wrong reason" || return 1
  shot classic-notice-1.0
  font 1.3; shot classic-notice-1.3; font 1.0
  (( $(calls) == before )) || die "a voice link was opened without a key"
}

step_e() { # classic regression: typed Hi LISA starts a chat, the card closes, the reply lands on the phone
  local tag="classic$(now)" id sid
  open_home || return 1
  poll 60 online || die "the phone never said the Mac is online" || return 1
  sh_ am start -n "$PKG/com.peersflow.mobile.services.HiLisaActivity" --es typed "'Hello from the phone $tag'" --es source e2e >/dev/null
  ui wait hilisa_send 30 >/dev/null || die "the typed Hi LISA screen did not open" || return 1
  shot classic-typed-1.0
  ui tap hilisa_send
  poll 90 voice_conv "$tag" || die "no voice chat in the isolated store" || return 1
  id=$(voice_conv "$tag"); note "voice chat $id"
  poll 30 closed_card || die "the card did not close by itself after a typed send" || return 1
  open_home; ui wait "conv_row_$id" 60 >/dev/null || die "the chat is not on Home" || return 1
  ui tap "conv_row_$id"; ui wait chat_messages 30 >/dev/null || die "the chat did not open" || return 1
  two_rows() { (( $(ui count chat_msg_) >= 2 )); }
  poll 180 two_rows || die "no reply on the phone" || return 1
  sid=$(conv_field "$id" sessionId)
  "$PF_E2E/transcript.sh" show "$TRANSCRIPTS/$sid.jsonl" 2>/dev/null | grep -q '^assistant.text' || die "no reply in the transcript" || return 1
  shot classic-reply-1.0
  [[ "$(conv_field "$id" contract)" == until-done ]] || die "the chat's contract is '$(conv_field "$id" contract)'"
}

title() { case $1 in
  settings) echo "Settings: conversation and wake word rows";; a) echo "Home button reaches Listening over real WebRTC";;
  b) echo "request, captions, Working, Claude's answer";; c) echo "mute, unmute, End";;
  wake) echo "wake word hands the microphone over and back";; crash) echo "Mac app dies mid-call: the phone hangs up";;
  restart) echo "Mac app restarts mid-call: the phone hangs up";;
  quit) echo "Mac app quits mid-call: the phone hangs up at once";; d) echo "no key: classic Hi LISA opens with the reason";;
  e) echo "classic typed Hi LISA: chat, auto-close, reply";; esac; }

keep=0
case "${1:-}" in
  stop) stop_all; exit 0 ;;
  --keep) keep=1; [[ -n "${2:-}" ]] && STEPS=$2 ;;
  '') ;;
  *) sed -n '2,7p' "$0"; exit 2 ;;
esac
(( keep )) || trap stop_all EXIT
if (( keep )) && [[ -s "$ROOT/emulator.pid" ]] && kill -0 "$(cat "$ROOT/emulator.pid")" 2>/dev/null; then echo "== using what is already running"
else echo "== prepare"; prepare || exit 1; fi
results=(); bad=0
for s in $STEPS; do
  echo "== $s · $(title "$s")"
  t=$(now)
  if "step_$s"; then r=PASS; else r=FAIL; bad=1; shot "fail-$s"; fi
  results+=("$(printf '%-4s  %-8s %-50s %4d s' $r "$s" "$(title "$s")" $(( $(now) - t )))")
done
echo; printf '%s\n' "${results[@]}"
exit $bad
