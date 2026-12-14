"""SDXLの人物参照に必要な重み2件を固定版から取得し、SHA-256を照合する。"""

import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from sdxl_character import DIRECTORY, FILES, REVISION, components
from setup_translation import fetch


def install():
    DIRECTORY.mkdir(parents=True, exist_ok=True)
    base = f"https://huggingface.co/h94/IP-Adapter/resolve/{REVISION}/"
    for (_, remote, *_), (_, path, _, _, _, digest) in zip(FILES, components()):
        fetch(base + remote + "?download=true", path, digest)


if __name__ == "__main__":
    install()
