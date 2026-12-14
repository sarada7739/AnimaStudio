"""日本語の変換用モデルと専用のCPU推論ライブラリを取得・照合する。"""

import hashlib
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory
from zipfile import ZipFile

ROOT = Path(__file__).resolve().parents[1]
MODEL = ROOT / "models" / "prompt" / "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"
SIZE = 2497281120
LIB = ROOT / "var" / "prompt-cpu-0.3.19"
REV = "a06e946bb6b655725eafa393f4a9745d460374c9"
WEIGHTS = f"https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF/resolve/{REV}/{MODEL.name}"
CHECKSUM = "3605803b982cb64aead44f6c1b2ae36e3acdb41d8e46c8a94c6533bc4c67e597"
WHEELS = {
    "https://github.com/abetlen/llama-cpp-python/releases/download/v0.3.19/"
    "llama_cpp_python-0.3.19-cp313-cp313-win_amd64.whl":
        "a7ff33fd7f76f4d747f13e032c66747c3c8b05b4ea185609c6b133032ec7249a",
    "https://files.pythonhosted.org/packages/3f/27/4570e78fc0bf5ea0ca45eb1de3818a23787af9b390c0b0a0033a1b8236f9/"
    "diskcache-5.6.3-py3-none-any.whl":
        "5e31b2d5fbad117cc363ebaf6b689474db18a1f6438bc82358b024abd4c2ca19",
}


def fetch(url, path, checksum):
    temp = path.with_suffix(path.suffix + ".part")
    if not path.exists():
        subprocess.run(["curl.exe", "--disable", "--fail", "--silent", "--show-error",
                        "--location", "--proto", "=https", "--retry", "4", "--connect-timeout", "25",
                        "--speed-limit", "1024", "--speed-time", "120", "--continue-at", "-",
                        "--output", str(temp), url], check=True)
    with (path if path.exists() else temp).open("rb") as stream:
        if hashlib.file_digest(stream, "sha256").hexdigest() != checksum:
            raise ValueError(f"照合値が一致しません。{path.name}")
    if not path.exists():
        temp.rename(path)
    print("照合済み", path.name, flush=True)


def install():
    if sys.version_info[:2] != (3, 13):
        sys.exit("画像スタジオ同梱のPython 3.13を使ってください。")
    MODEL.parent.mkdir(exist_ok=True, parents=True)
    LIB.parent.mkdir(exist_ok=True, parents=True)
    if not LIB.exists():
        with TemporaryDirectory(dir=LIB.parent) as directory:
            folder = Path(directory)
            for url, digest in WHEELS.items():
                wheel = folder / url.split("/")[-1]
                fetch(url, wheel, digest)
                with ZipFile(wheel) as archive:
                    archive.extractall(folder / "lib")
            (folder / "lib").rename(LIB)
    fetch(WEIGHTS + "?download=true", MODEL, CHECKSUM)


if __name__ == "__main__":
    install()
