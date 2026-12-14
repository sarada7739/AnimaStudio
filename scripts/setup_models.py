"""標準モデル・比較用モデル・部分修正用パッチを途中から取得し、SHA-256の一致後に公開する。"""

import argparse
import hashlib
from pathlib import Path
import subprocess
import sys


ROOT = Path(__file__).resolve().parents[1]
REVISION = "1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101"
BASE = f"https://huggingface.co/circlestone-labs/Anima/resolve/{REVISION}/split_files/"
FILES = {
    "diffusion_models/anima-turbo-v1.2b.safetensors": (
        4182230656, "15e47432107d9786008f9f0e0825b84db65f5b1a83f9cb6bdae08bd612abc25e"),
    "text_encoders/qwen_3_06b_base.safetensors": (
        1192135096, "cd2a512003e2f9f3cd3c32a9c3573f820bb28c940f73c57b1ddaa983d9223eba"),
    "vae/qwen_image_vae.safetensors": (
        253806246, "a70580f0213e67967ee9c95f05bb400e8fb08307e017a924bf3441223e023d1f"),
}
INT8_REVISION = "fb2abdd59d97b46eb4e8cab83abc009c43cc27e3"
INT8_NAME = "diffusion_models/anima-turbo-v1.2b-int8convrot.safetensors"
OPTIONAL_FILES = {
    "diffusion_models/anima-aesthetic-v1.1.safetensors": (
        4182230656, "3c1868387a3a1ff504bbb87c33678321965ead381fcf87afbd0264daa600c082"),
    INT8_NAME: (
        2649848838, "a0be11d6ec26a939d540673fbed85806d92a5502168e656da20d944dcfb435a6"),
}
INPAINT_REVISION = "5b79999eead3359a3b888af05ae868d5abed34a2"
INPAINT_NAME = "model_patches/anima-lllite-inpainting-v2.safetensors"
INPAINT_FILES = {
    INPAINT_NAME: (
        65772872, "5242e677d2be34ee70ca7c97c3b14ff5ee49838c03fc1e60ac4852a180db6ef5"),
}
FOUR_STEP_REVISION = "98596547a42978a7a4572d1bdecc2e57c26e05bb"
FOUR_STEP_NAME = "diffusion_models/anima_turbo_4step_v5_int8_gptq.safetensors"
FOUR_STEP_FILES = {
    FOUR_STEP_NAME: (
        2540645200, "e152ba8b6ffcff2b285b0aa6a7052ca14c1b24c9f514727e97aa15bdbf639166"),
}


def check_file(path, size, expected):
    if not path.is_file() or path.stat().st_size != size:
        raise ValueError(f"ファイルが未取得か、サイズが違います。{path}")
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
    if digest.hexdigest() != expected:
        raise ValueError(f"SHA-256 が一致しません。上書きせずに停止しました。{path}")
    print(f"照合済み　{path.name}  {digest.hexdigest()}", flush=True)


def install(verify_only=False, optional=False, inpaint=False, four_step=False):
    files = FILES.copy()
    if optional:
        files.update(OPTIONAL_FILES)
    if inpaint:
        files.update(INPAINT_FILES)
    if four_step:
        files.update(FOUR_STEP_FILES)
    for name, (size, expected) in files.items():
        dest = ROOT / "models" / name
        if verify_only or dest.exists():
            check_file(dest, size, expected)
            continue
        dest.parent.mkdir(exist_ok=True, parents=True)
        temp = dest.with_suffix(".part")
        if not temp.exists() or temp.stat().st_size < size:
            # 派生モデルにはそれぞれの配布元と固定した版を使う。
            if name == INT8_NAME:
                url = f"https://huggingface.co/Bedovyy/Anima-INT8/resolve/{INT8_REVISION}/{dest.name}"
                print(f"Bedovyy配布の量子化版を取得中　{dest.name}", flush=True)
            elif name == INPAINT_NAME:
                url = f"https://huggingface.co/Comfy-Org/Anima-LLLite/resolve/{INPAINT_REVISION}/{name}"
                print(f"Comfy-Org配布の部分修正用パッチを取得中　{dest.name}", flush=True)
            elif name == FOUR_STEP_NAME:
                url = f"https://huggingface.co/sorryhyun/anima-turbo-4step/resolve/{FOUR_STEP_REVISION}/merged/{dest.name}"
                print(f"sorryhyun配布の4ステップ版v5（統合済みINT8）を取得中　{dest.name}", flush=True)
            else:
                url = BASE + name
                print(f"公式配布元から取得中　{dest.name}", flush=True)
            result = subprocess.run([
                "curl.exe", "--disable", "--fail", "--silent", "--show-error",
                "--location", "--proto", "=https", "--retry", "4", "--connect-timeout", "25",
                "--speed-limit", "1024", "--speed-time", "120", "--continue-at", "-",
                "--output", str(temp), url + "?download=true",
            ])
            if result.returncode:
                raise ValueError(f"取得に失敗しました。再実行で再開できます。終了コード {result.returncode}")
        check_file(temp, size, expected)
        temp.rename(dest)


if __name__ == "__main__":
    if not sys.stdout.isatty():
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--verify", action="store_true", help="取得せず、保存済みファイルを照合する")
    parser.add_argument("--optional", action="store_true", help="Aesthetic v1.1とBedovyyのINT8版も含める")
    parser.add_argument("--inpaint", action="store_true", help="Anima-LLLiteの部分修正用パッチv2も含める")
    parser.add_argument("--four-step", action="store_true", help="sorryhyunの4ステップ版v5（統合済みINT8）も含める")
    args = parser.parse_args()
    try:
        install(verify_only=args.verify, optional=args.optional, inpaint=args.inpaint, four_step=args.four_step)
    except (OSError, ValueError) as error:
        sys.exit(str(error))
