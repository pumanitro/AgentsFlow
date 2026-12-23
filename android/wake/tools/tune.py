"""Measures the wake phrase on this Mac: `say` voices, clean / quiet / noisy, with the same loudness gate as the app.

    uv run --with sherpa-onnx==2.0.4 --with numpy python tune.py <clip dir>            # the shipped keywords.txt
    uv run --with sherpa-onnx==2.0.4 --with numpy python tune.py <clip dir> --grid     # score x threshold table
    ... tune.py <clip dir> --speech <folder of 16 kHz wav files>                             # false alarms per hour of ordinary speech

Synthetic voices only: it says nothing about the owner's voice, a real room or a real phone microphone.
"""
import argparse, collections, pathlib, re, subprocess, tempfile, wave
from concurrent.futures import ThreadPoolExecutor

import numpy as np
import sherpa_onnx

KWS = pathlib.Path(__file__).resolve().parent.parent / "src/main/assets/kws"
RATE, FRAME = 16000, 1600
# Keep equal to LoudnessGate.kt
OPEN_RMS, HANG_FRAMES, PREROLL_FRAMES = 90, 12, 5
TARGET_RMS, MAX_GAIN, LEVEL_DECAY = 2500, 8, 0.98

EN = ["Daniel", "Karen", "Moira", "Samantha", "Tessa", "Rishi", "Aman", "Tara", "Fred", "Kathy", "Ralph", "Junior",
      "Eddy (English (US))", "Flo (English (UK))", "Reed (English (US))", "Sandy (English (UK))"]
PL = ["Zosia"]
EN_YES = ["Hi Lisa", "Hey Lisa", "Hi Lisa, what is on my calendar today?"]
PL_YES = ["Hej Lisa", "Haj Lisa", "Hi Lisa", "Hej Lisa, co mam dzisiaj w kalendarzu?", "Haj Lisa, jaka jest pogoda?"]
EN_NO = ["Hi Louisa", "Hi Melissa", "Hey listen", "Hey Siri", "Hi Alice", "The Mona Lisa is in Paris",
         "I told Lisa about it yesterday", "High leases are a problem in this city",
         "He leaves at seven and comes home late", "Please send the report before the meeting starts"]
PL_NO = ["Hej, lista zakupów jest na stole", "Hej Liza", "Widziałem wczoraj Lisę w sklepie", "Halo, kto mówi?",
         "Hej, lis biega po lesie", "Czy możesz mi wysłać ten raport przed spotkaniem?", "Haj life to tylko moda",
         "Cześć, co u ciebie słychać?"]
PL_RATES = [140, 175, 210]


def clip_list():
    for v in EN:
        for t in EN_YES: yield True, "en", v, t, None
        for t in EN_NO: yield False, "en", v, t, None
    for v in PL:
        for r in PL_RATES:
            for t in PL_YES: yield True, "pl", v, t, r
            for t in PL_NO: yield False, "pl", v, t, r


def record(out: pathlib.Path, clip):
    yes, lang, voice, text, rate = clip
    name = re.sub(r"[^\w]+", "-", f"{'yes' if yes else 'no'}-{voice}-{rate or 0}-{text}")[:120] + ".wav"
    path = out / name
    if not path.exists() or path.stat().st_size < 5000:
        cmd = ["say", "-v", voice, "-o", str(path), "--data-format=LEI16@16000"] + (["-r", str(rate)] if rate else []) + [text]
        subprocess.run(cmd, check=True, timeout=300)
    with wave.open(str(path)) as w:
        pcm = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32)
    return clip, pcm


def condition(pcm, kind, seed):
    """clean: as spoken. quiet: about 1.5 m away. noisy: room-like (pink) noise 10 dB below the voice."""
    rng = np.random.default_rng(seed)
    voiced = pcm[np.abs(pcm) > 200]
    level = float(np.sqrt(np.mean(voiced**2))) if voiced.size else 1.0
    gain, noise = {"clean": (1.0, 15.0), "quiet": (500 / level, 40.0), "noisy": (1500 / level, 1500 / 10**0.5)}[kind]
    padded = np.concatenate([np.zeros(RATE), pcm * gain, np.zeros(int(RATE * 1.5))])
    return np.clip(padded + pink(rng, padded.size) * noise, -32768, 32767)


def pink(rng, n):
    spectrum = np.fft.rfft(rng.normal(0, 1, n))
    spectrum /= np.sqrt(np.maximum(np.arange(spectrum.size), n * 50 / RATE))   # flat below 50 Hz
    out = np.fft.irfft(spectrum, n)
    return out / np.std(out)


def gated(samples):
    """Same as LoudnessGate.kt: the frames to decode, with a short run-up, quiet speech lifted to a usual level."""
    held, hang, level = collections.deque(maxlen=PREROLL_FRAMES), 0, OPEN_RMS
    for i in range(0, len(samples) - FRAME + 1, FRAME):
        f = samples[i:i + FRAME]
        rms = np.sqrt(np.mean(f**2))
        level = max(rms, level * LEVEL_DECAY, OPEN_RMS)
        if rms >= OPEN_RMS: hang = HANG_FRAMES
        if hang == 0:
            held.append(f)
            continue
        hang -= 1
        gain = min(max(TARGET_RMS / level, 1), MAX_GAIN)
        for g in (*held, f): yield np.clip(g * gain, -32768, 32767)
        held.clear()


def spotter(keywords: str):
    f = tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8")
    f.write(keywords); f.close()
    m = "epoch-12-avg-2-chunk-16-left-64"
    return sherpa_onnx.KeywordSpotter(
        tokens=str(KWS / "tokens.txt"), encoder=str(KWS / f"encoder-{m}.int8.onnx"), decoder=str(KWS / f"decoder-{m}.onnx"),
        joiner=str(KWS / f"joiner-{m}.int8.onnx"), keywords_file=f.name, num_threads=1)


def heard(kws, samples) -> bool:
    s = kws.create_stream()
    for f in gated(samples):
        s.accept_waveform(RATE, f / 32768.0)
        while kws.is_ready(s):
            kws.decode_stream(s)
            if kws.get_result(s): return True
    return False


def read_wav(path: pathlib.Path):
    """16 kHz mono, 16-bit or float samples."""
    b = path.read_bytes()
    kind, rate, data = int.from_bytes(b[20:22], "little"), int.from_bytes(b[24:28], "little"), b.index(b"data") + 8
    if rate != RATE or kind not in (1, 3): raise SystemExit(f"{path}: need 16 kHz, 16-bit or float")
    if kind == 1: return np.frombuffer(b[data:len(b) - (len(b) - data) % 2], dtype=np.int16).astype(np.float32)
    return np.frombuffer(b[data:len(b) - (len(b) - data) % 4], dtype=np.float32) * 32767


def speech(keywords, folder: pathlib.Path):
    """Ordinary speech with nobody calling Lisa: every detection is a false alarm."""
    kws, files = spotter(keywords), sorted(folder.rglob("*.wav"))
    def one(part):
        x = np.concatenate([np.concatenate([read_wav(f), np.zeros(RATE // 2)]) for f in part])
        x = np.clip(x * min(20, 1200 / np.sqrt(np.mean(x**2))), -32768, 32767)
        s, alarms = kws.create_stream(), 0
        for f in gated(x):
            s.accept_waveform(RATE, f / 32768.0)
            while kws.is_ready(s):
                kws.decode_stream(s)
                if kws.get_result(s):
                    alarms += 1
                    kws.reset_stream(s)
        return len(x) / RATE, alarms
    with ThreadPoolExecutor(6) as pool:
        out = list(pool.map(one, [files[i:i + 15] for i in range(0, len(files), 15)]))
    return sum(o[0] for o in out) / 3600, sum(o[1] for o in out), len(files)


def measure(keywords, sounds, show=False):
    kws, tally = spotter(keywords), collections.Counter()
    def one(item):
        clip, kind, samples = item
        return clip, kind, heard(kws, samples)
    with ThreadPoolExecutor(6) as pool:
        for clip, kind, hit in pool.map(one, sounds):
            tally[(clip[0], clip[1], kind, hit)] += 1
            if show and hit != clip[0]:
                print(f"  {'MISSED' if clip[0] else 'FALSE '} {kind:5} {clip[2]} {clip[4] or ''}: {clip[3]}")
    return tally


def cells(t):
    out = []
    for yes in (True, False):
        for lang in ("en", "pl"):
            for kind in ("clean", "quiet", "noisy"):
                hit, miss = t[(yes, lang, kind, True)], t[(yes, lang, kind, False)]
                out.append(f"{hit}/{hit + miss}")
    return " | ".join(out)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("clips", type=pathlib.Path)
    ap.add_argument("--grid", action="store_true")
    ap.add_argument("--speech", type=pathlib.Path, nargs="*")
    ap.add_argument("--keywords", type=pathlib.Path, default=KWS / "keywords.txt")
    a = ap.parse_args()
    base = a.keywords.read_text(encoding="utf-8")
    if a.speech:
        for folder in a.speech:
            hours, alarms, n = speech(base, folder)
            print(f"{folder.name}: {alarms} false alarms in {hours:.2f} h ({n} recordings)", flush=True)
        return
    a.clips.mkdir(parents=True, exist_ok=True)
    with ThreadPoolExecutor(6) as pool:
        recorded = list(pool.map(lambda c: record(a.clips, c), clip_list()))
    sounds = [(c, k, condition(p, k, i)) for i, (c, p) in enumerate(recorded) for k in ("clean", "quiet", "noisy")]
    print(f"{len(recorded)} clips x 3 conditions, {sum(len(s) for _, _, s in sounds) / RATE / 60:.1f} min of audio")
    print("| setting | heard en clean | en quiet | en noisy | heard pl clean | pl quiet | pl noisy "
          "| false en clean | en quiet | en noisy | false pl clean | pl quiet | pl noisy |\n|" + "---|" * 13)
    if not a.grid:
        print(f"| shipped | {cells(measure(base, sounds, show=True))} |")
        return
    for score in (1.0, 1.5, 2.0):
        for threshold in (0.1, 0.2):
            text = re.sub(r"#\S+", f"#{threshold}", re.sub(r":\S+", f":{score}", base))
            print(f"| {score} / {threshold} | {cells(measure(text, sounds))} |", flush=True)


if __name__ == "__main__":
    main()
