#!/usr/bin/env python3
"""Download Helsinki-NLP Opus-MT en-es and es-en and convert them to CTranslate2 int8.

Runtime translation only needs ctranslate2 and sentencepiece, which Argos already installs.
Conversion needs transformers and CPU torch, and runs only when the converted files are missing.
"""
from __future__ import annotations

import os
import shutil
import subprocess
import sys
from pathlib import Path

MODELS = {
    "en-es": "Helsinki-NLP/opus-mt-en-es",
    "es-en": "Helsinki-NLP/opus-mt-es-en",
}
NEEDED = ("model.bin", "source.spm", "target.spm")


def root() -> Path:
    return Path(os.environ.get("DIGEST_OPUS_DIR", Path.home() / ".cache" / "digest-opus-ct2")).expanduser()


def ready(direction: str) -> bool:
    d = root() / f"opus-mt-{direction}-ct2-int8"
    return all((d / name).exists() for name in NEEDED)


def convert(direction: str, repo: str) -> None:
    from huggingface_hub import snapshot_download

    dest = root() / f"opus-mt-{direction}-ct2-int8"
    src = root() / f"src-{direction}"
    snapshot_download(
        repo_id=repo,
        local_dir=str(src),
        allow_patterns=["config.json", "pytorch_model.bin", "source.spm", "target.spm", "vocab.json", "tokenizer_config.json", "generation_config.json"],
    )
    # Older Marian checkpoints are not zip files, and current transformers refuses them.
    import torch
    weights = src / "pytorch_model.bin"
    state = torch.load(weights, map_location="cpu", weights_only=False)
    torch.save(state, weights)

    tmp = root() / f"tmp-{direction}"
    if tmp.exists():
        shutil.rmtree(tmp)
    subprocess.check_call([
        sys.executable, "-m", "ctranslate2.converters.transformers",
        "--model", str(src),
        "--output_dir", str(tmp),
        "--quantization", "int8",
        "--force",
    ])
    for name in ("source.spm", "target.spm"):
        shutil.copy2(src / name, tmp / name)
    if dest.exists():
        shutil.rmtree(dest)
    tmp.rename(dest)
    shutil.rmtree(src, ignore_errors=True)
    print(f"prepared {dest}")


def main() -> int:
    root().mkdir(parents=True, exist_ok=True)
    for direction, repo in MODELS.items():
        if ready(direction):
            print(f"Opus {direction} int8 already present")
            continue
        convert(direction, repo)
        if not ready(direction):
            print(f"Opus {direction} conversion did not produce required files", file=sys.stderr)
            return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
