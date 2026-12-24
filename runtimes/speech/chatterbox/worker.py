"""Chatterbox synthesis worker. Reads one JSON object from stdin and writes one JSON object to stdout.

Network access is never attempted: the caller supplies an explicit local model directory and sets
HF_HUB_OFFLINE=1. A missing file is an error, not a download.
"""
from __future__ import annotations

import contextlib
import importlib.metadata
import json
import os
import platform
import re
import sys
from typing import Any

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")

MODEL_FILES = ("ve.safetensors", "t3_cfg.safetensors", "s3gen.safetensors", "tokenizer.json", "conds.pt")
# Chatterbox is most stable on one to three sentences. Longer narration is split on sentence ends.
MAX_CHUNK_CHARS = 280
PAUSE_SECONDS = 0.18


def capabilities() -> dict[str, Any]:
    import torch

    devices = ["cpu"]
    if torch.cuda.is_available():
        devices.append("cuda")
    return {
        "chatterboxVersion": importlib.metadata.version("chatterbox-tts"),
        "pythonVersion": platform.python_version(),
        "devices": devices,
    }


def split_text(text: str) -> list[str]:
    sentences = [part.strip() for part in re.split(r"(?<=[.!?])\s+", text.strip()) if part.strip()]
    chunks: list[str] = []
    for sentence in sentences:
        if chunks and len(chunks[-1]) + 1 + len(sentence) <= MAX_CHUNK_CHARS:
            chunks[-1] = f"{chunks[-1]} {sentence}"
        else:
            chunks.append(sentence)
    return chunks


def synthesize(payload: dict[str, Any]) -> dict[str, Any]:
    import numpy as np
    import soundfile
    import torch
    from chatterbox.tts import ChatterboxTTS

    model_dir = payload["modelDir"]
    for name in MODEL_FILES:
        if not os.path.isfile(os.path.join(model_dir, name)):
            raise FileNotFoundError(os.path.join(model_dir, name))
    model = ChatterboxTTS.from_local(model_dir, payload["device"])
    sample = payload.get("voiceSample")
    if sample:
        # Compute the cloned voice once and reuse it for every chunk.
        native = model.conds.t3
        model.prepare_conditionals(sample, exaggeration=float(payload["exaggeration"]))
        blend = float(payload.get("accentBlend", 0))
        if blend > 0:
            # Only pronunciation moves toward the built-in speaker; the timbre (conds.gen) stays cloned.
            own = model.conds.t3.speaker_emb
            mixed = (1 - blend) * own + blend * native.speaker_emb
            model.conds.t3.speaker_emb = mixed * (
                own.norm(dim=-1, keepdim=True) / mixed.norm(dim=-1, keepdim=True)
            )
            model.conds.t3.cond_prompt_speech_tokens = native.cond_prompt_speech_tokens
    chunks: list[Any] = []
    pause = np.zeros(int(model.sr * PAUSE_SECONDS), dtype=np.float32)
    for index, text in enumerate(split_text(payload["text"])):
        # One seed per chunk keeps the same request reproducible without repeating one prosody.
        torch.manual_seed((int(payload["seed"]) + index) % (2**31))
        wav = model.generate(
            text,
            exaggeration=float(payload["exaggeration"]),
            cfg_weight=float(payload["cfgWeight"]),
        )
        samples = wav.detach().cpu().numpy().astype(np.float32).reshape(-1)
        if chunks:
            chunks.append(pause)
        chunks.append(samples)
    if not chunks:
        raise ValueError("Chatterbox produced no audio")
    soundfile.write(payload["outputPath"], np.concatenate(chunks), model.sr, subtype="PCM_16")
    return {"sampleRate": int(model.sr)}


def main() -> None:
    command = sys.argv[1]
    payload = json.load(sys.stdin)
    # Library banners/warnings must never corrupt the JSON result on stdout.
    with contextlib.redirect_stdout(sys.stderr):
        result = capabilities() if command == "capabilities" else synthesize(payload)
    json.dump(result, sys.stdout, ensure_ascii=False, separators=(",", ":"))


if __name__ == "__main__":
    main()
