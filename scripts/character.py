"""人物参照アダプターの固定版と、顔を含めて描き直す処理。"""

import hashlib
from io import BytesIO
from pathlib import Path

from PIL import Image
from setup_models import ROOT
from runtime_errors import MissingModel

WEIGHT = ROOT / "models" / "character" / "anima_ref_adapter_v2_r64.safetensors"
SHA256 = "71dda6079e18d354e16e3347bc49a9b710afd9495c378efbb833d30cac9cb81b"
REVISION = "b729afd0c3307f27438df42697ccafaecf051d26"
SIZE = 183605032
CODE = "f02d54dd34593b4d4ce27b38de2a996049aeac58"
SOURCE = WEIGHT.parent / "anima-ref-adapter.py.txt"
CODE_HASH = "6d8a7b0ebf7b7ef53352aa9d753ab6c68a6259a6edac7dd301eb5a51f9555c33"
NODE = "anima_studio_character_v2.py"


def install_node(state):
    """検査した推論部分だけを単一のノードとして許可する。外部通信と追加経路は含めない。"""
    if not WEIGHT.is_file() or WEIGHT.stat().st_size != SIZE or not SOURCE.is_file():
        return []
    raw = SOURCE.read_bytes()
    if hashlib.sha256(raw).hexdigest() != CODE_HASH:
        return []
    source = raw.decode("utf-8")
    # 版を固定した配布原稿から参照用の演算と後処理を使用。ほかの方式・読込先選択・Web拡張を省く。
    def section(start, end):
        pos = source.index(start)
        return source[pos:source.index(end, pos)]

    body = (section("from __future__", "def _lora_names")
            + section("def _adapter_key", "def _make_extra_conds")
            + section("def _flat_dims", "class AnimaRefAdapter:")
            + "class AnimaRefAdapter:\n"
            + section("    def _apply_legacy", "class AnimaRefGuiderImpl"))
    body = body.replace("import huggingface_hub\n", "")
    wrapper = Path(__file__).with_name("character_node.py").read_text(encoding="utf-8")
    header = ("# ArcAnima/ComfyUI-Anima-Ref-Adapter " + CODE + " (Apache-2.0)\n"
              "# Anima Studio用にオフライン推論に限定。ライセンスは models/character/LICENSE-APACHE.txt\n")
    payload = (header + body + "\nWEIGHT_FILE = " + repr(str(WEIGHT)) + "\n" + wrapper).encode()
    path = state / "custom_nodes" / NODE
    if not path.is_file() or path.read_bytes() != payload:
        temp = path.with_suffix(".tmp")
        with temp.open("xb") as stream:
            stream.write(payload)
        temp.replace(path)
    return [NODE]


def check():
    if not WEIGHT.is_file() or WEIGHT.stat().st_size != SIZE or not SOURCE.is_file():
        raise MissingModel("人物参照用のファイルがありません。同梱Pythonで scripts/setup_character.py を実行し、再起動してください。")
    with WEIGHT.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != SHA256:
            raise MissingModel("人物参照アダプターの照合に失敗しました。ファイルを確認してください。")
    if hashlib.sha256(SOURCE.read_bytes()).hexdigest() != CODE_HASH:
        raise MissingModel("人物参照用コードが変更されています。固定版を確認してください。")


def patch_workflow(graph, folder, raw, strength):
    # 顔を含めて全画面をノイズから描く。初期潜在・最終画像に参照画像の画素は混ぜない。
    with Image.open(BytesIO(raw)) as image:
        rgb = image.convert("RGB")
        rgb.info.clear()
        rgb.save(folder / "character.png")
    sampler = graph["7"]["inputs"]
    graph["10"] = dict(class_type="LoadImage", inputs=dict(image=f"{folder.name}/character.png"))
    graph["11"] = dict(class_type="StudioAnimaCharacter", inputs=dict(
        model=sampler["model"], vae=graph["8"]["inputs"]["vae"], image=["10", 0],
        strength=strength, cfg=sampler["cfg"]))
    sampler["model"] = ["11", 0]
