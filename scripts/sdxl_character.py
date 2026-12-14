"""SDXLの人物参照用重みと、顔を描き直すための入力処理。"""

import hashlib
from functools import lru_cache
from io import BytesIO
from pathlib import Path

from PIL import Image

from runtime_errors import MissingModel
from setup_models import ROOT

REVISION = "018e402774aeeddd60609b4ecdb7e298259dc729"
DIRECTORY = ROOT / "models" / "character" / "sdxl"
NODE = "studio_sdxl_character.py"
FILES = (
    ("character", "sdxl_models/ip-adapter-plus-face_sdxl_vit-h.safetensors",
     "IP-Adapter Plus Face SDXL ViT-H", 847517512,
     "677ad8860204f7d0bfba12d29e6c31ded9beefdf3e4bbd102518357d31a292c1"),
    ("clip_vision", "models/image_encoder/model.safetensors",
     "CLIP ViT-H/14", 2528373448,
     "6ca9667da1ca9e0b0f75e46bb030f7e011f44f86cbfb8d5a36590fcd7507b030"),
)


def components():
    return tuple((role, DIRECTORY / Path(remote).name, name, REVISION, size, digest)
                 for role, remote, name, size, digest in FILES)


def available():
    try:
        return all(path.is_file() and path.stat().st_size == size
                   for _, path, _, _, size, _ in components())
    except OSError:
        return False


def _stamp(path):
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


@lru_cache(maxsize=2)
def _verify(path, stamp, digest):
    # 連続生成では同じ3.38GBを毎回読み直さず、差し替えと更新時に再照合する。
    with path.open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != digest or _stamp(path) != stamp:
            raise MissingModel(f"SDXLの人物参照用ファイルの照合に失敗しました。{path.name}")


def check():
    if not available():
        raise MissingModel("SDXLの人物参照には同梱Pythonで scripts/setup_sdxl_character.py を実行し、再起動してください。")
    for _, path, _, _, _, digest in components():
        _verify(path, _stamp(path), digest)


def install_node(state):
    if not available():
        return []
    source = Path(__file__).with_name("sdxl_character_node.py").read_text(encoding="utf-8")
    adapter, vision = (item[1] for item in components())
    paths = f"\nADAPTER_FILE = {str(adapter)!r}\nVISION_FILE = {str(vision)!r}\n"
    payload = (source + paths).encode()
    path = state / "custom_nodes" / NODE
    if not path.is_file() or path.read_bytes() != payload:
        temp = path.with_suffix(".tmp")
        with temp.open("xb") as stream:
            stream.write(payload)
        temp.replace(path)
    return [NODE]


def patch_workflow(graph, folder, raw, ref):
    # 顔枠を中心に少し余白を取る。画像端では背景色で補い、縦横比を変えない。
    with Image.open(BytesIO(raw)) as source:
        w, h = source.size
        cx, cy = w * ref["x"], h * ref["y"]
        radius = max(w * ref["rx"], h * ref["ry"]) * 1.12
        frame = source.convert("RGB").transform(
            (224, 224), Image.Transform.EXTENT,
            (cx - radius, cy - radius, cx + radius, cy + radius),
            Image.Resampling.BICUBIC, fillcolor=(127, 127, 127))
        frame.info.clear()
        frame.save(folder / "face.png")
    sampler = graph["7"]["inputs"]
    graph["10"] = dict(class_type="LoadImage", inputs=dict(image=f"{folder.name}/face.png"))
    graph["11"] = dict(class_type="StudioSDXLCharacter", inputs=dict(
        model=sampler["model"], image=["10", 0], strength=ref["strength"]))
    sampler["model"] = ["11", 0]
