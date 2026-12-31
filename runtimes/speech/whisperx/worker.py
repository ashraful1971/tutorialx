from __future__ import annotations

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
    # Whisper and the alignment models know languages, not regions: "en", never "en-US".
    language = payload["language"].split("-")[0].lower()
    audio = whisperx.load_audio(payload["audioPath"])
    model = whisperx.load_model(
        payload["model"], device, compute_type=payload["computeType"], language=language
    )
    transcription = model.transcribe(audio, batch_size=4, language=language)
    align_model, metadata = whisperx.load_align_model(
        language_code=language, device=device
    )
    transcript = " ".join(str(segment.get("text", "")).strip() for segment in transcription["segments"]).strip()
    # Time the approved words, so a misheard name ("cloud code") never reaches the captions.
    approved = str(payload.get("text") or "").strip()
    duration = len(audio) / whisperx.audio.SAMPLE_RATE
    segments = (
        [{"text": approved, "start": 0.0, "end": duration}] if approved else transcription["segments"]
    )
    result = whisperx.align(segments, align_model, metadata, audio, device, return_char_alignments=False)
    words = [
        {
            "text": str(word.get("word", "")).strip(),
            "startSeconds": word.get("start"),
            "endSeconds": word.get("end"),
        }
        for segment in result.get("segments", [])
        for word in segment.get("words", [])
    ]
    if approved:
        fill_gaps(words, duration)
    return {"transcript": transcript, "words": words}


def fill_gaps(words: list[dict[str, Any]], duration: float) -> None:
    """Words without letters the model knows, such as "200", share the silence between their neighbours."""
    index = 0
    while index < len(words):
        if words[index]["startSeconds"] is not None and words[index]["endSeconds"] is not None:
            index += 1
            continue
        stop = index
        while stop < len(words) and (words[stop]["startSeconds"] is None or words[stop]["endSeconds"] is None):
            stop += 1
        start = words[index - 1]["endSeconds"] if index else 0.0
        end = words[stop]["startSeconds"] if stop < len(words) else duration
        if end - start >= 0.02 * (stop - index):
            step = (end - start) / (stop - index)
            for offset, word in enumerate(words[index:stop]):
                word["startSeconds"] = round(start + step * offset, 3)
                word["endSeconds"] = round(start + step * (offset + 1), 3)
        index = stop


def main() -> None:
    command = sys.argv[1]
    payload = json.load(sys.stdin)
    # The libraries log to stdout, which carries the one JSON reply.
    reply, sys.stdout = sys.stdout, sys.stderr
    result = capabilities() if command == "capabilities" else align(payload)
    json.dump(result, reply, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
