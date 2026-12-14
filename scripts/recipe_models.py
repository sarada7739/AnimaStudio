"""生成時はファイル情報だけを控え、保存時に固定版または手元の重みと照合する。"""

from dataclasses import dataclass
from functools import lru_cache
import hashlib
import os
import stat
from threading import Lock

import character
import engine
import sdxl_character
import setup_models as setup


_VERSIONS = {
    "turbo": "Anima Turbo v1.2b BF16",
    "int8": "Anima Turbo v1.2b INT8 ConvRot（Bedovyy）",
    "aesthetic": "Anima Aesthetic v1.1",
    "four": "Anima Turbo 4Step v5 INT8 GPTQ（sorryhyun）",
}
_CHANGED = "生成時からモデルが変更されました。使用する版を確認して再生成してください。"
_MISSING = "モデルを読み取れません。必要なファイルの導入状況を確認してください。"
_lock = Lock()


@dataclass(frozen=True)
class _File:
    role: str
    key: str
    version: str
    revision: str
    file: str
    expected: str | None
    stamp: tuple


@dataclass(frozen=True)
class _Snapshot:
    model: str
    lllite: bool
    character_adapter: bool
    files: tuple[_File, ...]
    loras: tuple[tuple[str, float], ...]


def _stamp(info):
    if not stat.S_ISREG(info.st_mode):
        raise ValueError(_MISSING)
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns


def character_components(model):
    """顔を描き直す方式で使う固定版を、保存時と復元時に同じ表から取得する。"""
    if model in engine.VARIANTS:
        return (
            ("character", character.WEIGHT, "Anima Reference Adapter v2 r64",
             character.REVISION, character.SIZE, character.SHA256),
            ("character_code", character.SOURCE, "ComfyUI-Anima-Ref-Adapter",
             character.CODE, None, character.CODE_HASH),
        )
    return sdxl_character.components()


def snapshot(model, lllite=False, loras=None, *, character_adapter=False):
    """使用する重みだけを対象にし、ファイルの中身は読まない。"""
    if not isinstance(model, str) or type(lllite) is not bool or (lllite and model not in _VERSIONS):
        raise ValueError("制作条件に使用するモデルと部分修正の指定を確認してください。")
    if type(character_adapter) is not bool or (character_adapter and lllite):
        raise ValueError("人物の描き直しと部分修正パッチは併用できません。")
    revisions = {"int8": setup.INT8_REVISION, "four": setup.FOUR_STEP_REVISION}
    manifest = setup.FILES | setup.OPTIONAL_FILES | setup.FOUR_STEP_FILES | setup.INPAINT_FILES
    files = []

    def add(role, key, version, revision="local", relative=None):
        # 検出したモデルとLoRAはカタログの識別子からだけ開く。絶対パスは保存しない。
        if relative is None:
            path = engine.asset_path(key)
            size, expected = None, None
            relative = path.name
        else:
            path = setup.ROOT / "models" / relative
            size, expected = manifest[relative]
        # 同梱PythonのWindows版はパスとハンドルで変更時刻の扱いが異なるため、後者に統一する。
        with path.open("rb", buffering=0) as stream:
            info = os.fstat(stream.fileno())
        if size is not None and info.st_size != size:
            raise ValueError("モデルのサイズが固定版と異なります。導入状況を確認してください。")
        files.append(_File(role, key, version, revision, relative, expected, _stamp(info)))

    try:
        if model in _VERSIONS:
            add("model", model, _VERSIONS[model], revisions.get(model, setup.REVISION),
                "diffusion_models/" + engine.VARIANTS[model][0])
            add("text_encoder", "qwen_3_06b_base", "Qwen3-0.6B Base", setup.REVISION,
                "text_encoders/qwen_3_06b_base.safetensors")
            add("vae", "qwen_image_vae", "Qwen Image VAE", setup.REVISION,
                "vae/qwen_image_vae.safetensors")
            if lllite:
                add("patch", "lllite", "Anima-LLLite Inpainting v2", setup.INPAINT_REVISION, setup.INPAINT_NAME)
        else:
            # SDXL系のテキストエンコーダーとVAEはチェックポイントに含まれる。
            add("model", model, engine.model_profile(model)["family"])
        if character_adapter:
            for role, path, name, revision, size, digest in character_components(model):
                relative = path.relative_to(setup.ROOT / "models").as_posix()
                manifest[relative] = size, digest
                add(role, role, name, revision, relative)
        selected = engine.validate_loras(model, loras) if loras is not None else []
        for item in selected:
            add("lora", item["id"], "LoRA")
    except (OSError, KeyError):
        raise ValueError(_MISSING) from None
    return _Snapshot(model, lllite, character_adapter, tuple(files),
                     tuple((item["id"], item["strength"]) for item in selected))


@lru_cache(maxsize=16)
def _verified_hash(path, stamp, expected):
    # 一致した照合値だけをプロセス内で再利用する。ファイル本体は保持しない。
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        if _stamp(os.fstat(stream.fileno())) != stamp:
            raise ValueError(_CHANGED)
        for chunk in iter(lambda: stream.read(8 * 1024 * 1024), b""):
            digest.update(chunk)
        if _stamp(os.fstat(stream.fileno())) != stamp:
            raise ValueError(_CHANGED)
    value = digest.hexdigest()
    if expected is not None and value != expected:
        raise ValueError("モデルのSHA-256が固定版と一致しません。モデルの照合をやり直してください。")
    return value


def verify(before):
    """保存時に全ファイルを再点検し、条件ファイルに必要な版と照合値だけを返す。"""
    if not isinstance(before, _Snapshot):
        raise ValueError("生成時のモデル情報がありません。再生成してから保存してください。")

    def check():
        selected = [dict(id=key, strength=strength) for key, strength in before.loras]
        if snapshot(before.model, before.lllite, selected or None, character_adapter=before.character_adapter) != before:
            raise ValueError(_CHANGED)

    # 同時に保存しても同じ重みを重ねて読み込まない。生成時の情報取得は待たせない。
    with _lock:
        check()
        result = {"patch": None}
        for part in before.files:
            try:
                path = engine.asset_path(part.key) if part.expected is None else setup.ROOT / "models" / part.file
                value = _verified_hash(path, part.stamp, part.expected)
            except OSError:
                raise ValueError(_MISSING) from None
            item = dict(key=part.key, version=part.version, revision=part.revision, file=part.file, sha256=value)
            if part.role == "lora":
                result.setdefault("loras", []).append(item)
            else:
                result[part.role] = item
        # 後のファイルを照合中に、先に検査したファイルが差し替わった場合も拒否する。
        check()
        return result
