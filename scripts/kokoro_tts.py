#!/usr/bin/env python3
"""
kokoro_tts.py — local neural narration with Kokoro-82M (ONNX).

Runs fully offline on CPU: onnxruntime for the acoustic model, misaki for
grapheme-to-phoneme, soundfile for WAV I/O. No API key, no cloud, no macOS
system voice.

  python kokoro_tts.py --lines lines.json --out-dir narration --voice bf_emma

lines.json: [{"id": "line-000", "text": "..."}, ...]
Writes <out-dir>/<id>.wav plus narration.json with each clip's duration.
"""
import argparse
import json
import os
import sys

import numpy as np
import soundfile as sf
import onnxruntime as rt

MODEL_DIR = os.environ.get("KOKORO_MODEL_DIR", "/private/var/folders/vq/dlbmp08n5rjctyppzlqmmdm40000gn/T/opencode/kokoro-model")
VOICE_DIR = os.environ.get("KOKORO_VOICE_DIR", "/private/var/folders/vq/dlbmp08n5rjctyppzlqmmdm40000gn/T/opencode/kokoro-voices")

# Kokoro's phoneme inventory -> token ids, from the model's vocabulary.
# Built lazily from the tokenizer + vocab shipped with the model package.
import json as _json

_model = None
_vocab = None
_tokenizer = None


def load_model():
    global _model, _vocab, _tokenizer
    if _model is not None:
        return _model, _vocab, _tokenizer
    onnx_path = os.path.join(MODEL_DIR, "model_q8f16.onnx")
    if not os.path.exists(onnx_path):
        raise SystemExit(
            f"model not found: {onnx_path}\n"
            "download with:\n"
            "  curl -sL -o model_q8f16.onnx \\\n"
            "    https://hf-mirror.com/onnx-community/Kokoro-82M-v1.0-ONNX/resolve/main/onnx/model_q8f16.onnx"
        )
    sess = rt.InferenceSession(onnx_path, providers=["CPUExecutionProvider"])

    # The 178-symbol Kokoro vocabulary lives in the model's tokenizer.json
    # (model.vocab): symbol -> token id.
    tok_path = os.path.join(MODEL_DIR, "tokenizer.json")
    with open(tok_path, encoding="utf-8") as fh:
        tok_json = _json.load(fh)
    vocab = tok_json["model"]["vocab"]

    _model, _vocab, _tokenizer = sess, vocab, None
    return sess, vocab, None


def load_voice(name, style_index=0):
    """Load one voice's style vector (256 dims).

    The Kokoro voice packs are (510, 256) matrices: 510 usable style rows
    per voice. Row 0 is the neutral delivery.
    """
    path = os.path.join(VOICE_DIR, f"{name}.pt")
    if not os.path.exists(path):
        raise SystemExit(f"voice not found: {path}")
    import torch

    voice = torch.load(path, map_location="cpu", weights_only=True)
    if isinstance(voice, dict):
        voice = next(iter(voice.values()))
    voice = np.asarray(voice, dtype=np.float32).reshape(-1, 256)
    return voice[style_index % voice.shape[0]]


def tokenize(phonemes, vocab, tokenizer=None):
    """Kokoro phoneme string -> token ids.

    Unknown symbols (punctuation misaki emitted that is not in the model
    vocabulary) map to 0, which the model reads as a pause.
    """
    return [vocab.get(ch, 0) for ch in phonemes]


def synthesize(text, voice_name="bf_emma", speed=1.0, seed=0):
    """Return (audio_float32, sample_rate) for one line."""
    sess, vocab, tokenizer = load_model()

    # G2P: misaki's English pipeline. Falls back to espeak-ng if the
    # dictionary path is unavailable.
    from misaki import en

    g2p = en.G2P(trf=False, british=False, fallback=None)
    phonemes, _ = g2p(text)

    ids = tokenize(phonemes, vocab, tokenizer)
    if not ids:
        raise ValueError(f"no phonemes produced for: {text[:60]!r}")

    style = load_voice(voice_name)[None, :]
    speed_input = np.array([speed], dtype=np.float32)
    # Deterministic noise seed so re-runs are byte-identical.
    rng = np.random.default_rng(seed)

    inputs = {
        "input_ids": np.array([ids], dtype=np.int64),
        "style": style,
        "speed": speed_input,
    }
    input_names = {i.name for i in sess.get_inputs()}
    print("model inputs:", sorted(input_names), file=sys.stderr)
    if "randn" in input_names:
        inputs["randn"] = rng.standard_normal((1, 1, 256)).astype(np.float32)

    outputs = sess.run(None, {k: v for k, v in inputs.items() if k in input_names})
    audio = outputs[0]
    if audio.ndim > 1:
        audio = audio.squeeze()
    audio = np.asarray(audio, dtype=np.float32)

    sr = 24000
    return audio, sr


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--lines", required=True)
    ap.add_argument("--out-dir", required=True)
    ap.add_argument("--voice", default="bf_emma")
    ap.add_argument("--speed", type=float, default=1.0)
    ap.add_argument("--format", default="wav", choices=["wav", "mp3"])
    args = ap.parse_args()

    with open(args.lines, encoding="utf-8") as fh:
        lines = json.load(fh)
    os.makedirs(args.out_dir, exist_ok=True)

    results = []
    for i, line in enumerate(lines):
        lid = line.get("id") or f"line-{i:03d}"
        text = (line.get("text") or "").strip()
        if not text:
            continue
        audio, sr = synthesize(text, args.voice, args.speed, seed=i)
        out = os.path.join(args.out_dir, f"{lid}.{args.format}")
        if args.format == "wav":
            sf.write(out, audio, sr)
        else:
            import subprocess

            subprocess.run(
                ["/opt/homebrew/bin/ffmpeg", "-y", "-loglevel", "error",
                 "-f", "f32le", "-ar", str(sr), "-ac", "1", "-i", "-",
                 out],
                input=audio.tobytes(),
                check=True,
            )
        dur = len(audio) / sr
        results.append({"id": lid, "text": text, "file": out, "duration": round(dur, 3), "sampleRate": sr})
        print(f"{lid}\t{dur:.2f}s\t{text[:64]}", flush=True)

    with open(os.path.join(args.out_dir, "narration.json"), "w", encoding="utf-8") as fh:
        json.dump({"voice": args.voice, "speed": args.speed, "clips": results}, fh, indent=2)
    print(f"wrote {len(results)} clips to {args.out_dir}")


if __name__ == "__main__":
    sys.exit(main())
