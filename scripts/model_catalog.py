"""ローカルのチェックポイントとLoRAを起動時に照合し、画面には識別子だけを渡す。"""

from collections import Counter
from dataclasses import dataclass
from functools import lru_cache
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import stat
from threading import BoundedSemaphore

from PIL import Image, ImageOps
from safetensors import safe_open, SafetensorError

from setup_models import ROOT
from runtime_errors import MissingModel


# 先頭のステップが選択時の初期値。各配布版の指定は同名の .studio.json で優先できる。
PRESETS = {
    "illustrious": dict(steps=[24, 20, 28], cfg=6.0, sampler="euler_ancestral", scheduler="normal", quality_tags=True),
    "pony": dict(steps=[25, 20, 30], cfg=6.0, sampler="euler_ancestral", scheduler="normal", quality_tags=True),
    "sdxl": dict(steps=[30, 20, 40], cfg=5.5, sampler="dpmpp_2m", scheduler="karras", quality_tags=False),
}
SAMPLERS = ("euler", "euler_ancestral", "dpmpp_2m", "dpmpp_2m_sde", "dpmpp_sde", "dpm_2", "heun", "ddim")
SCHEDULERS = ("normal", "simple", "karras", "exponential", "sgm_uniform", "beta")
_resize = BoundedSemaphore(2)


def _regular(path, *, folder=False):
    try:
        info = path.lstat()
    except OSError:
        return False
    return (not getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
            and (stat.S_ISDIR if folder else stat.S_ISREG)(info.st_mode))


def folders(root):
    """対象を画像用の既知の配置と、PCで明示した追加フォルダに限定する。"""
    if os.environ.get("ANIMA_LOCAL_MODELS_ONLY") == "1":
        # 配布版は利用者が配置したものだけを検出し、隣のアプリには触れない。
        return {kind: [root / "models" / kind] if _regular(root / "models" / kind, folder=True) else []
                for kind in ("checkpoints", "loras")}
    bases = [root / "models", root, root / "ComfyUI_windows_portable/ComfyUI/models",
             root.parent / "ComfyUI/models",
             root.parent / "stable-diffusion-webui/models", root.parent / "stable-diffusion-webui-forge/models"]
    paths = {}
    for kind, names in (("checkpoints", ("checkpoints", "Stable-diffusion")), ("loras", ("loras", "Lora"))):
        candidates = [base / name for base in bases for name in names]
        for value in os.environ.get("ANIMA_" + kind.upper(), "").split(os.pathsep):
            if value and Path(value).is_absolute():
                candidates.append(Path(value))
        paths[kind] = list(dict.fromkeys(p for p in candidates if _regular(p, folder=True)))
    return paths


def _json(path):
    if _regular(path) and path.stat().st_size <= 1024 * 1024:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
        if isinstance(data, dict):
            return data
    return {}


def _imported_ids(root):
    """移行前の制作条件を開けるよう、検出済みの相対名にだけ旧IDを対応させる。"""
    manifest = root / "models/import-manifest.json"
    try:
        records = _json(manifest)
    except (OSError, ValueError, RecursionError):
        raise RuntimeError("移行したモデルのID台帳を読み取れません。models/import-manifest.json を確認してください。") from None
    result = {}
    for name, record in records.items():
        if not isinstance(record, dict) or "id" not in record:
            continue
        prefix = {"checkpoints":"ck", "loras":"lr"}.get(name.partition("/")[0])
        key = record["id"]
        if not prefix or not isinstance(key, str) or not re.fullmatch(prefix + r"[0-9a-f]{20}", key):
            raise RuntimeError("移行したモデルのIDが不正です。models/import-manifest.json を確認してください。")
        result[name] = key
    if len(set(result.values())) != len(result):
        raise RuntimeError("移行したモデルのIDが重複しています。models/import-manifest.json を確認してください。")
    return result


def _hint(text):
    text = text.casefold()
    if "pony" in text or "pdxl" in text:
        return "pony"
    if re.search(r"illustrious|illuxl|ilxl|noob", text):
        return "illustrious"
    if re.search(r"\banima\b|anima[_-]", text):
        return "anima"
    return None


def _identify(path, relative, lora, override):
    # 重みの値は読まず、ヘッダーのテンソル名と次元から非対応の構成を除く。
    with safe_open(str(path), framework="np") as file:
        keys = file.keys()
        meta = file.metadata() or {}
        dims = {file.get_slice(k).get_shape()[-1] for k in keys
                if "attn2" in k and "to_k" in k and file.get_slice(k).get_shape()}
        if not lora:
            if 2048 not in dims or not all(any(k.startswith(prefix) for k in keys) for prefix in
                    ("model.diffusion_model.", "conditioner.embedders.0.", "conditioner.embedders.1.", "first_stage_model.")):
                return None
        elif not any(k.endswith(("lora_down.weight", "lora_A.weight", "lora.down.weight", "hada_w1_a", "lokr_w1"))
                     for k in keys):
            return None
    base = " ".join(meta.get(key, "") for key in ("modelspec.architecture", "ss_base_model_version"))
    for suffix in (".civitai.info", ".json"):
        try:
            info = _json(path.with_suffix(suffix))
        except (ValueError, OSError, RecursionError):
            continue
        if info.get("baseModel"):
            base = str(info["baseModel"]) + " " + base
            break
    family = override.get("family")
    if family is None:
        for hint in (base, meta.get("ss_sd_model_name", ""), path.stem, meta.get("modelspec.title", "")):
            family = _hint(hint)
            if family:
                break
        if not family:
            for folder in reversed(Path(relative).parts[:-1]):
                if folder.casefold() in ("pony", "ponyxl", "illustrious", "illustriousxl", "noobai", "anima"):
                    family = _hint(folder)
                    break
    if lora:
        # 旧形式のLoRAを除外する。XL共通のLoRAは3系統で選べる。
        xl = 2048 in dims or any(k.startswith("lora_te2_") for k in keys) or re.search("sdxl|diffusion.xl", base, re.I)
        if family == "anima":
            return None if xl else "anima"
        if not xl and (768 in dims or 1024 in dims or not family):
            return None
        if family in ("pony", "illustrious"):
            return family
        return "xl" if family in (None, "sdxl", "xl") else None
    if "family" in override and family not in PRESETS:
        raise ValueError()
    return family if family in PRESETS else "sdxl"


def _profile(path, relative, lora):
    custom = _json(path.with_suffix(".studio.json"))
    family = _identify(path, relative, lora, custom)
    if not family:
        raise ValueError()
    if lora:
        strength = custom.get("strength", 0.8)
        if type(strength) not in (int, float) or not -2 <= strength <= 2:
            raise ValueError()
        return dict(family=family, strength=strength)
    defaults = PRESETS[family]
    profile = {key:custom.get(key, value) for key, value in defaults.items()}
    steps = profile["steps"]
    if type(steps) is int:
        steps = profile["steps"] = [steps]
    if (not isinstance(steps, list) or not 1 <= len(steps) <= 3
            or not all(type(n) is int and 1 <= n <= 100 for n in steps) or len(set(steps)) != len(steps)
            or type(profile["cfg"]) not in (float, int) or not 0 <= profile["cfg"] <= 30
            or profile["sampler"] not in SAMPLERS or profile["scheduler"] not in SCHEDULERS
            or type(profile["quality_tags"]) is not bool):
        raise ValueError()
    return dict(family=family, **profile)


def _stamp(path):
    info = path.stat()
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns


@dataclass(frozen=True)
class Asset:
    key: str
    path: Path
    relative: str
    stamp: tuple
    profile: dict

    def sample(self, root):
        # 本体が入れ替わった場合、以前の試験用見本を別の版に流用しない。
        version = sha256(str(self.stamp).encode()).hexdigest()[:12]
        return root / "var/model-thumbnails" / f"{self.key}-{version}.jpg"


class Catalog:
    def __init__(self, root):
        self.root = root
        self.paths = folders(root)
        imported = _imported_ids(root)
        self.skipped = 0
        self.models = {}
        self.loras = {}
        for kind, roots in self.paths.items():
            lora = kind == "loras"
            items = self.loras if lora else self.models
            for base in roots:
                for folder, dirs, files in os.walk(base):
                    dirs[:] = sorted(n for n in dirs if n != ".git" and _regular(Path(folder) / n, folder=True))
                    for name in sorted(files):
                        if not name.lower().endswith(".safetensors"):
                            continue
                        path = Path(folder) / name
                        relative = str(path.relative_to(base))
                        try:
                            if not _regular(path) or self._first(kind, relative) != path:
                                raise ValueError()
                            stamp = _stamp(path)
                            profile = _profile(path, relative, lora)
                            key = None
                            if base == root / "models" / kind:
                                key = imported.get(path.relative_to(root / "models").as_posix())
                            if key is None:
                                # 配布版の識別子は、別PCや別ドライブでも同じ配置から復元できるようにする。
                                location = (path.relative_to(root / "models") if os.environ.get("ANIMA_LOCAL_MODELS_ONLY") == "1"
                                            else path)
                                key = ("lr" if lora else "ck") + sha256(location.as_posix().casefold().encode()).hexdigest()[:20]
                            if key in items:
                                raise ValueError()
                            items[key] = Asset(key, path, relative, stamp, profile)
                        except (OSError, ValueError, TypeError, RecursionError, SafetensorError):
                            self.skipped += 1
            counts = Counter(item.path.stem for item in items.values())
            for item in items.values():
                name = item.path.stem
                if counts[name] > 1:
                    name = str(Path(item.relative).with_suffix(""))
                item.profile.update(id=item.key, name=name)

    def _first(self, kind, relative):
        # ComfyUIと検索順を揃える。同じ相対パスの別ファイルに誤って切り替えない。
        return next((p / relative for p in self.paths[kind] if (p / relative).is_file()), None)

    def checked(self, key):
        item = self.models.get(key) or self.loras.get(key)
        if item:
            kind = "checkpoints" if key in self.models else "loras"
            try:
                if (self._first(kind, item.relative) == item.path and _regular(item.path)
                        and item.path.resolve(strict=True) == item.path and _stamp(item.path) == item.stamp):
                    return item
            except (OSError, RuntimeError):
                pass
        raise MissingModel("モデルまたはLoRAが未検出か変更されています。画像スタジオを再起動してください。")

    def config(self, state):
        # ComfyUI が既定の先頭に差し込むので、検索先を逆順で登録する。
        data = {}
        for kind, paths in self.paths.items():
            for index, path in enumerate(reversed(paths)):
                data[f"{kind}_{index}"] = {kind:path.as_posix(), "is_default":True}
        dest = state / "studio-model-paths.yaml"
        dest.write_text(json.dumps(data, ensure_ascii=False), encoding="utf-8")
        return dest


@lru_cache(maxsize=1)
def catalog():
    return Catalog(ROOT)


def preview_path(asset):
    for stem in (".preview", ""):
        for suffix in (".png", ".jpg", ".jpeg", ".webp"):
            path = asset.path.with_suffix(stem + suffix)
            if _regular(path):
                return path
    sample = asset.sample(ROOT)
    return sample if _regular(sample) else None


def thumbnail(path):
    """元ファイルや画像内の付加情報を配信せず、縮小した静止画だけを返す。"""
    if (not path or not _regular(path) or path.resolve(strict=True) != path
            or path.stat().st_size > 24 * 1024**2):
        raise ValueError()
    return _thumbnail(path, _stamp(path))


@lru_cache(maxsize=96)
def _thumbnail(path, stamp):
    with _resize, Image.open(path, formats=("JPEG", "PNG", "WEBP")) as source, BytesIO() as stream:
        if source.width * source.height > 16_777_216:
            raise ValueError()
        source.thumbnail((384, 384), Image.Resampling.LANCZOS)
        image = ImageOps.exif_transpose(source).convert("RGB")
        image.info.clear()
        image.save(stream, "JPEG", quality=88)
        return stream.getvalue()
