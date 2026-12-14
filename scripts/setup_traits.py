"""人物の特徴推定用のWD SwinV2 v3とCPU版ONNX Runtimeを分離して導入する。"""

from pathlib import Path
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

sys.path.insert(0, str(Path(__file__).resolve().parent))
from setup_translation import ROOT, fetch


LIB = ROOT / "var" / "traits-cpu-1.23.2"
WHEEL = ("https://files.pythonhosted.org/packages/4a/93/aba75358133b3a941d736816dd392f687e7eab77215a6e429879080b76b6/"
         "onnxruntime-1.23.2-cp313-cp313-win_amd64.whl")
WHEEL_HASH = "1f9cc0a55349c584f083c1c076e611a7c35d5b867d5d6e6d6c823bf821978088"
REV = "627aef95638667ddcaa3ac8ae625e88ea5b02f51"
URL = f"https://huggingface.co/SmilingWolf/wd-swinv2-tagger-v3/resolve/{REV}"
MODEL = ROOT / "models" / "traits" / "model.onnx"
TAGS = MODEL.with_name("selected_tags.csv")
FILES = {
    TAGS: "298633d94d0031d2081c0893f29c82eab7f0df00b08483ba8f29d1e979441217",
    MODEL: "e6774bff34d43bd49f75a47db4ef217dce701c9847b546523eb85ff6dbba1db1",
}


def install():
    if sys.version_info[:2] != (3, 13):
        sys.exit("画像スタジオ同梱のPython 3.13を使ってください。")
    MODEL.parent.mkdir(exist_ok=True, parents=True)
    LIB.parent.mkdir(exist_ok=True, parents=True)
    if not LIB.exists():
        with TemporaryDirectory(dir=LIB.parent) as directory:
            folder = Path(directory)
            wheel = folder / WHEEL.split("/")[-1]
            fetch(WHEEL, wheel, WHEEL_HASH)
            with ZipFile(wheel) as archive:
                archive.extractall(folder / "lib")
            (folder / "lib").rename(LIB)
    for path, digest in FILES.items():
        fetch(f"{URL}/{path.name}?download=true", path, digest)


if __name__ == "__main__":
    install()
