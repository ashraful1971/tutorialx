# Optional Kokoro runtime

Kokoro-82M is an optional, fully local speech engine. It is isolated from the base Node install and
nothing in TutorialX downloads it. `pyproject.toml` pins `kokoro==0.9.4`; `uv.lock` freezes the whole
environment with artifact hashes, including the spaCy English model wheel that misaki would
otherwise fetch at first use. Python 3.10 through 3.12 is supported.

```sh
cd runtimes/speech/kokoro
uv sync --frozen --python 3.12     # creates .venv; downloads only the hashed, locked packages
```

On Linux, the default PyTorch wheel from PyPI is large (it bundles CUDA libraries). For a CPU-only
install, add the CPU index as an explicit uv source in your local copy of `pyproject.toml` and
re-lock before syncing, or pass `--index https://download.pytorch.org/whl/cpu`.

## Model files (explicit, manual)

The worker runs with `HF_HUB_OFFLINE=1` and only reads local paths. Obtain `hexgrad/Kokoro-82M`
yourself (Apache-2.0), review its license/size, and place it in a directory such as
`~/models/Kokoro-82M` containing `config.json`, `kokoro-v1_0.pth`, and `voices/*.pt`. Record the
SHA-256 of `kokoro-v1_0.pth` in provider configuration (`weightsSha256`) so readiness verifies it.

See [local speech](../../../docs/local-speech.md) for provider configuration and diagnostics.
