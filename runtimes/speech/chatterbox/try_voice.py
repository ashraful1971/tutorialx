"""Try a cloned voice: turn a phone recording into a clean reference WAV and speak a test line.

    .venv/bin/python try_voice.py --recording me.m4a --model-dir ~/models/chatterbox --out ~/my-voice

Writes voice-sample.wav (pass it to `tutorialx video create --voice-sample`) and test.wav. Needs
ffmpeg on PATH. Everything stays on this machine. Clone only your own voice, or one whose speaker
agreed to it.
"""
from __future__ import annotations

import argparse
import shutil
import subprocess
from pathlib import Path

import soundfile
from worker import synthesize

DEFAULT_TEXT = (
    "Hello, and welcome back. In this tutorial, I will show you how to set up your first project, "
    "step by step. By the end, you will have a working app that you can share with anyone."
)
MIN_SECONDS = 6
# Remove rumble, shorten long pauses (only the first 10 seconds shape the voice), even the level.
FILTERS = (
    "highpass=f=70,"
    "silenceremove=start_periods=1:start_threshold=-35dB:"
    "stop_periods=-1:stop_duration=0.35:stop_silence=0.25:stop_threshold=-35dB,"
    "loudnorm=I=-20:TP=-2"
)


def prepare(recording: Path, sample: Path) -> float:
    if not recording.is_file():
        raise SystemExit(f"Recording not found: {recording}")
    if not shutil.which("ffmpeg"):
        raise SystemExit("ffmpeg is required to convert the recording.")
    result = subprocess.run(
        ["ffmpeg", "-nostdin", "-v", "error", "-y", "-i", str(recording), "-vn", "-af", FILTERS]
        + ["-ac", "1", "-ar", "24000", "-c:a", "pcm_s16le", str(sample)],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        raise SystemExit(f"ffmpeg could not read the recording:\n{result.stderr.strip()}")
    seconds = soundfile.info(str(sample)).duration
    if seconds < MIN_SECONDS:
        raise SystemExit(f"Only {seconds:.1f} s of speech; record at least {MIN_SECONDS} (10-20 is best).")
    return seconds


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--recording", type=Path, required=True)
    parser.add_argument("--model-dir", type=Path, required=True)
    parser.add_argument("--out", type=Path, required=True)
    parser.add_argument("--text", default=DEFAULT_TEXT)
    parser.add_argument("--exaggeration", type=float, default=0.5)
    parser.add_argument("--cfg-weight", type=float, default=0.5)
    parser.add_argument("--accent-blend", type=float, default=0, help="0-1: toward native pronunciation")
    parser.add_argument("--seed", type=int, default=1)
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    args = parser.parse_args()

    out = args.out.expanduser().resolve()
    out.mkdir(parents=True, exist_ok=True)
    sample = out / "voice-sample.wav"
    seconds = prepare(args.recording.expanduser(), sample)
    print(f"Voice sample: {sample} ({seconds:.1f} s of speech)")
    test = out / "test.wav"
    synthesize(
        {
            "modelDir": str(args.model_dir.expanduser().resolve()),
            "device": args.device,
            "text": args.text,
            "seed": args.seed,
            "exaggeration": args.exaggeration,
            "cfgWeight": args.cfg_weight,
            "voiceSample": str(sample),
            "accentBlend": args.accent_blend,
            "outputPath": str(test),
        }
    )
    print(f"Test speech:  {test} ({soundfile.info(str(test)).duration:.1f} s)")


if __name__ == "__main__":
    main()
