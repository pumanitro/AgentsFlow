"""Writes src/main/assets/kws/keywords.txt from the phrases below, using the model's own word pieces.

    uv run --with sentencepiece==0.2.1 python -I build-keywords.py

Line format of sherpa-onnx: "<pieces> :<score> #<threshold> @<label>". The score lifts the phrase during the search,
the threshold is the least average probability that counts as heard. tune.py measured both values.
"""
import pathlib
import sentencepiece as spm

HERE = pathlib.Path(__file__).resolve().parent
KWS = HERE.parent / "src/main/assets/kws"
LABEL = "HI_LISA"
SCORE, THRESHOLD = 1.0, 0.1

# The two phrases as English words.
PHRASES = ["HI LISA", "HEY LISA"]

# What the model actually writes down when people say them (found by letting it transcribe 17 voices, a Polish one
# included). It was trained on running English speech and rarely spells the name "LISA"; without these lines it misses
# more than half of the clips. "I LISA" and "HO LY S IR" were tried and dropped: ordinary speech set them off.
HEARD_AS = [
    "▁HIGH LY Z A", "▁HIGH LY ▁S IR", "▁HIGH ▁LE S A", "▁HIGH ▁LE IS ER", "▁HA R LE Y ▁S IR",   # Hi Lisa
    "▁HE Y ▁LE S A", "▁HE Y ▁LI Z A", "▁HE ▁LI S A",                                            # Hey Lisa
    "▁HE LI S A", "▁HA LI S A", "▁HA LI Z A", "▁HA IL ES A",                                    # Hej Lisa, Polish voice
]


def tokens() -> set[str]:
    return {line.split()[0] for line in (KWS / "tokens.txt").read_text(encoding="utf-8").splitlines() if line.strip()}


def main() -> None:
    sp = spm.SentencePieceProcessor(model_file=str(HERE / "bpe.model"))
    known = tokens()
    spellings = [sp.encode(phrase, out_type=str) for phrase in PHRASES] + [h.split() for h in HEARD_AS]
    unknown = {p for pieces in spellings for p in pieces if p not in known}
    if unknown:
        raise SystemExit(f"pieces the model does not know: {sorted(unknown)}")
    text = "".join(f"{' '.join(pieces)} :{SCORE} #{THRESHOLD} @{LABEL}\n" for pieces in spellings)
    (KWS / "keywords.txt").write_text(text, encoding="utf-8")
    print(text, end="")


if __name__ == "__main__":
    main()
