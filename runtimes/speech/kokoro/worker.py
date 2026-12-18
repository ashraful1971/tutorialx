"""Kokoro synthesis worker. Reads one JSON object from stdin and writes one JSON object to stdout.

Network access is never attempted: the caller supplies explicit local model/voice paths and sets
HF_HUB_OFFLINE=1. A missing file is an error, not a download.
"""
from __future__ import annotations

import contextlib
import importlib.metadata
import json
import os
import platform
import sys
from typing import Any

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")


def capabilities() -> dict[str, Any]:
    import torch

    devices = ["cpu"]
    if torch.cuda.is_available():
        devices.append("cuda")
    return {
        "kokoroVersion": importlib.metadata.version("kokoro"),
        "pythonVersion": platform.python_version(),
        "devices": devices,
    }


def synthesize(payload: dict[str, Any]) -> dict[str, Any]:
    import numpy as np
    import soundfile
    from kokoro import KModel, KPipeline

    model_dir = payload["modelDir"]
    device = payload["device"]
    voice_path = payload["voicePath"]
    for path in (voice_path, os.path.join(model_dir, "kokoro-v1_0.pth"), os.path.join(model_dir, "config.json")):
        if not os.path.isfile(path):
            raise FileNotFoundError(path)
    model = KModel(
        repo_id="hexgrad/Kokoro-82M",  # label only; config and weights are explicit local files
        config=os.path.join(model_dir, "config.json"),
        model=os.path.join(model_dir, "kokoro-v1_0.pth"),
    ).to(device).eval()
    pipeline = KPipeline(
        lang_code=payload["languageCode"], repo_id="hexgrad/Kokoro-82M", model=model, device=device
    )
    chunks: list[Any] = []
    tokens: list[dict[str, Any]] | None = []
    offset = 0.0
    sample_rate = 24000
    for result in pipeline(payload["text"], voice=voice_path, speed=payload["speed"]):
        audio = result.audio
        if audio is None:
            continue
        samples = audio.detach().cpu().numpy() if hasattr(audio, "detach") else np.asarray(audio)
        chunks.append(samples)
        chunk_tokens = getattr(result, "tokens", None)
        if chunk_tokens is None or tokens is None:
            tokens = None
        else:
            for token in chunk_tokens:
                start = getattr(token, "start_ts", None)
                end = getattr(token, "end_ts", None)
                tokens.append(
                    {
                        "text": str(token.text),
                        "startSeconds": None if start is None else offset + float(start),
                        "endSeconds": None if end is None else offset + float(end),
                    }
                )
        offset += len(samples) / sample_rate
    if not chunks:
        raise ValueError("Kokoro produced no audio")
    soundfile.write(payload["outputPath"], np.concatenate(chunks), sample_rate, subtype="PCM_16")
    return {"tokens": tokens}


def main() -> None:
    command = sys.argv[1]
    payload = json.load(sys.stdin)
    # Library banners/warnings must never corrupt the JSON result on stdout.
    with contextlib.redirect_stdout(sys.stderr):
        result = capabilities() if command == "capabilities" else synthesize(payload)
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
