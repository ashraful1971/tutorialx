from __future__ import annotations

import contextlib
import importlib.metadata
import json
import os
import platform
import sys
from typing import Any

# The caller passes a bare environment; the model caches are found through the home folder.
os.environ.setdefault("HOME", os.path.expanduser("~"))


def capabilities() -> dict[str, Any]:
    import torch

    devices = ["cpu"]
    if torch.cuda.is_available():
        devices.append("cuda")
    return {
        "version": importlib.metadata.version("whisperx"),
        "pythonVersion": platform.python_version(),
        "devices": devices,
    }


def align(payload: dict[str, Any]) -> dict[str, Any]:
    import whisperx

    device = payload["device"]
    # WhisperX knows "en", not "en-US".
    language = payload["language"].split("-")[0].lower()
    audio = whisperx.load_audio(payload["audioPath"])
    model = whisperx.load_model(
        payload["model"], device, compute_type=payload["computeType"], language=language
    )
    transcription = model.transcribe(audio, batch_size=4, language=language)
    align_model, metadata = whisperx.load_align_model(
        language_code=language, device=device
    )
    transcript = " ".join(str(item.get("text", "")).strip() for item in transcription["segments"]).strip()
    # Time the approved words when they are known, so a misheard word never reaches the captions.
    approved = str(payload.get("text") or "").strip()
    segments = (
        [{"text": approved, "start": 0.0, "end": len(audio) / 16000}]
        if approved
        else transcription["segments"]
    )
    result = whisperx.align(
        segments, align_model, metadata, audio, device, return_char_alignments=False
    )
    words = []
    for segment in result.get("segments", []):
        for word in segment.get("words", []):
            words.append(
                {
                    "text": str(word.get("word", "")).strip(),
                    "startSeconds": word.get("start"),
                    "endSeconds": word.get("end"),
                }
            )
    return {
        "transcript": transcript,
        "words": words,
    }


def main() -> None:
    command = sys.argv[1]
    payload = json.load(sys.stdin)
    # Library messages must never corrupt the JSON result on stdout.
    with contextlib.redirect_stdout(sys.stderr):
        result = capabilities() if command == "capabilities" else align(payload)
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
