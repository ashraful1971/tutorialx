from __future__ import annotations

import contextlib
import importlib.metadata
import json
import platform
import sys
from typing import Any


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
    audio = whisperx.load_audio(payload["audioPath"])
    model = whisperx.load_model(
        payload["model"], device, compute_type=payload["computeType"], language=payload["language"]
    )
    transcription = model.transcribe(audio, batch_size=4, language=payload["language"])
    align_model, metadata = whisperx.load_align_model(
        language_code=payload["language"], device=device
    )
    transcript = " ".join(
        str(segment.get("text", "")).strip() for segment in transcription["segments"]
    ).strip()
    # Time the approved words. The transcript is only used to report what was said differently.
    text = str(payload.get("text", "")).strip() or transcript
    spoken = [{"text": text, "start": 0.0, "end": len(audio) / 16000}]
    result = whisperx.align(
        spoken, align_model, metadata, audio, device, return_char_alignments=False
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
    # WhisperX logs to stdout, which must carry nothing but the JSON result.
    with contextlib.redirect_stdout(sys.stderr):
        result = capabilities() if command == "capabilities" else align(payload)
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
