"""Animaの人物参照に使う推論コード・モデル・使用条件を固定版で取得する。"""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
from character import CODE, SOURCE, CODE_HASH, WEIGHT, REVISION, SHA256
from setup_translation import fetch


def install():
    folder = WEIGHT.parent
    folder.mkdir(parents=True, exist_ok=True)
    github = f"https://raw.githubusercontent.com/ArcAnima/ComfyUI-Anima-Ref-Adapter/{CODE}/"
    hf = f"https://huggingface.co/ElectronGirl/anima-ref-adapter/resolve/{REVISION}/"
    fetch(github + "LICENSE", folder / "LICENSE-APACHE.txt",
          "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30")
    fetch(github + "__init__.py", SOURCE, CODE_HASH)
    fetch(hf + "LICENSE.md", folder / "LICENSE-MODEL.md",
          "ee956174133d7c2cdcf220440c7726187eaf4b50e8e48ee32194353a22164d15")
    fetch(hf + WEIGHT.name + "?download=true", WEIGHT, SHA256)


if __name__ == "__main__":
    install()
