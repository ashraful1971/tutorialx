# Optional Chatterbox runtime

Chatterbox (`ResembleAI/chatterbox`, MIT) is an optional, fully local, English speech engine and the
default voice for `tutorialx video create` when its model directory is configured. It is isolated from
the base Node install and nothing in TutorialX downloads it. `pyproject.toml` pins
`chatterbox-tts==0.1.7`; `uv.lock` freezes the whole environment with artifact hashes. Python 3.10
through 3.12 is supported.

```sh
cd runtimes/speech/chatterbox
uv sync --frozen --python 3.12     # creates .venv; downloads only the hashed, locked packages
```

The lock pins `setuptools<81` on purpose: the output watermarker (`resemble-perth`) imports
`pkg_resources`, which newer setuptools removed, and without it Chatterbox fails at startup with
`'NoneType' object is not callable`.

On Linux, the default PyTorch wheel from PyPI is large (it bundles CUDA libraries). For a CPU-only
install, add the CPU index as an explicit uv source in your local copy of `pyproject.toml` and
re-lock before syncing.

## Model files (explicit, manual)

The worker runs with `HF_HUB_OFFLINE=1` and only reads local paths. Obtain `ResembleAI/chatterbox`
yourself (MIT), review its license/size (about 3 GB), and place these five files in one directory such
as `~/models/chatterbox`: `ve.safetensors`, `t3_cfg.safetensors`, `s3gen.safetensors`,
`tokenizer.json`, and `conds.pt`. Record the SHA-256 of `t3_cfg.safetensors` in provider configuration
(`weightsSha256`) so readiness verifies it.

To hear a cloned voice, run `try_voice.py`; see
[clone your own voice](../../../docs/local-speech.md#clone-your-own-voice).

See [local speech](../../../docs/local-speech.md) for provider configuration and diagnostics.
