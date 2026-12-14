"""選択した生成結果の条件を検証し、区分別の独立したフォルダに保存する。"""

from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
from io import BytesIO
import json
from pathlib import Path
import re
from tempfile import TemporaryDirectory
import uuid

from PIL import Image

import engine
import inpaint
import recipe_models
import reference
import setup_models
import works
from hand_guides import GUIDES


@dataclass(frozen=True)
class Capture:
    mode: str
    weights: object
    settings: dict
    text_digest: bytes
    mask_digest: bytes | None
    original_digest: bytes | None
    original_path: Path | None
    origin: str | None
    strength: float | None
    reference_digest: bytes | None


def before_generation(data, edit):
    """生成のたびに数GBの重みを読み直さず、保存時の照合用にファイル情報だけを控える。"""
    model = data.get("model", "turbo")
    if not isinstance(model, str):
        return None
    try:
        ref = data.get("reference")
        if isinstance(ref, dict) and ref.get("placement") == "character":
            return None if edit else recipe_models.snapshot(model, loras=data.get("loras"), character_adapter=True)
        patch = ((edit or "reference" in data) and model in engine.VARIANTS
                 and (setup_models.ROOT / "models" / setup_models.INPAINT_NAME).is_file())
        if data.get("loras"):
            return recipe_models.snapshot(model, patch, data["loras"])
        return recipe_models.snapshot(model, patch)
    except (OSError, ValueError):
        # 任意保存が使えない場合も、もとの生成処理と入力検査は妨げない。
        return None


def capture(weights, data, result, source, original_path):
    """本文、原画像、マスク本体をサーバーの参照表に残さない。"""
    if weights is None or result.get("model") != weights.model:
        return None
    if result.get("lllite", False) is not weights.lllite:
        return None
    ref = data.get("reference")
    if (isinstance(ref, dict) and ref.get("placement") == "character") != weights.character_adapter:
        return None
    if data.get("raw_prompt", False) is not result.get("raw_prompt", False):
        return None
    prompt = data.get("prompt")
    if not isinstance(prompt, str) or not prompt.strip():
        return None
    keys = ("seed", "width", "height", "steps", "quality_tags", "hand_guide")
    if any(key not in result for key in keys):
        return None
    settings = {key:result[key] for key in keys}
    guide = settings["hand_guide"]
    if guide != "none" and guide not in GUIDES:
        return None
    try:
        profile = engine.model_profile(weights.model)
        labels = engine.quality_labels(weights.model, settings["quality_tags"])
    except (OSError, KeyError, ValueError):
        return None
    settings.update(cfg=profile["cfg"], sampler=profile["sampler"], scheduler=profile["scheduler"],
                    rating="safe" if data["mode"] == "general" else "nsfw", quality_labels=labels)
    if result.get("raw_prompt"):
        if settings["quality_tags"] or guide != "none":
            return None
        settings.update(raw_prompt=True, rating="none")
    reference_digest = None
    if "reference" in data or "reference" in result:
        if (source is not None or not isinstance(ref, dict) or not isinstance(ref.get("image"), str)
                or result.get("reference") != {k:v for k,v in ref.items() if k != "image"}):
            return None
        settings["reference"] = dict(result["reference"])
        reference_digest = sha256(ref["image"].encode()).digest()
    if weights.model not in engine.VARIANTS:
        settings["family"] = profile["family"]
    if data.get("loras") or result.get("loras"):
        selected = [dict(id=key, strength=strength) for key, strength in weights.loras]
        if result.get("loras") != selected:
            return None
        settings["loras"] = selected
    if guide != "none":
        settings["hand_guide_sha256"] = sha256(GUIDES[guide]["text"].encode()).hexdigest()
    original_digest = mask_digest = origin = strength = None
    if source is not None:
        mask = data.get("mask")
        strength = result.get("denoise")
        if not isinstance(mask, str) or strength is None:
            return None
        origin = "external" if original_path is None else "sample" if data["source"].startswith("/sample") else "studio"
        mask_digest = sha256(mask.encode()).digest()
        original_digest = sha256(source).digest()
    return Capture(data["mode"], weights, settings, sha256(prompt.strip().encode()).digest(),
                   mask_digest, original_digest, original_path, origin, strength, reference_digest)


def check_request(data):
    if (data.get("mode") not in ("general", "adult") or type(data.get("include_prompt")) is not bool
            or not isinstance(data.get("url"), str) or not re.fullmatch(r"/image/[0-9a-f]{32}", data["url"])):
        raise ValueError("保存する画像と本文の指定を確認してください。")


def _inputs(record, data):
    fields = {"mode", "url", "include_prompt"}
    if data["include_prompt"]:
        fields.add("prompt")
        text = data.get("prompt")
        if (not isinstance(text, str) or not 1 <= len(text) <= 2000
                or sha256(text.encode()).digest() != record.text_digest):
            raise ValueError("本文が生成時の入力と一致しません。")
    if record.origin:
        fields.add("mask")
        mask = data.get("mask")
        if not isinstance(mask, str) or sha256(mask.encode()).digest() != record.mask_digest:
            raise ValueError("マスクが生成時の範囲と一致しません。")
        if record.origin == "external":
            fields.add("original")
    if record.reference_digest is not None:
        fields.add("reference")
        image = data.get("reference")
        if not isinstance(image, str) or sha256(image.encode()).digest() != record.reference_digest:
            raise ValueError("生成時の参照画像がありません。元のタブで画像を選び直してください。")
    if data.keys() != fields or data["mode"] != record.mode:
        raise ValueError("この画像には指定した内容を保存できません。")


def _png(rgb):
    # 画像に含まれていたテキストやファイル情報を引き継がず、RGB値だけを記録する。
    with Image.fromarray(rgb) as image, BytesIO() as stream:
        image.save(stream, format="PNG")
        return stream.getvalue()


def _edit(output, record, data, files):
    if record.origin == "external":
        source = inpaint.decode_png(data["original"], inpaint.SOURCE_LIMIT)
    elif record.origin == "sample":
        source = record.original_path.read_bytes()
    else:
        source = works.image_bytes(output, record.mode, record.original_path)
    if sha256(source).digest() != record.original_digest:
        raise ValueError("修正時の原画と一致しません。")
    size = (record.settings["width"], record.settings["height"])
    raw, rgb, selected = inpaint.prepare({"denoise":record.strength, "mask":data["mask"]}, source, size)
    # 境界の中間階調も推論で使うので、二値化した選択範囲だけにはしない。
    files["source.png"] = _png(rgb)
    files["mask.png"] = _png(inpaint.pixels(raw, size))
    return {
        "denoise":record.strength, "lllite":record.weights.lllite,
        "selected_pixels":int(selected.sum()), "crop":inpaint.region(selected),
        "edge_radius":inpaint.edge_radius(selected),
        "source":{"file":"source.png", "kind":record.origin, "input_sha256":record.original_digest.hex(),
                  "sha256":sha256(files["source.png"]).hexdigest()},
        "mask":{"file":"mask.png", "sha256":sha256(files["mask.png"]).hexdigest()}
    }


def save(output, record, entry, data, publish):
    """すべての照合と書き込みを終え、同じタブの参照が有効な場合だけ公開する。"""
    _inputs(record, data)
    path, checksum = entry
    components = recipe_models.verify(record.weights)
    if sha256(works.image_bytes(output, record.mode, path)).digest() != checksum:
        raise ValueError("生成したPNGが変更されています。別の画像の条件は保存できません。")
    now = datetime.now().astimezone()
    save_id = uuid.uuid4().hex
    files = {}
    manifest = {
        "format":"anima-studio.conditions", "version":1, "saved_at":now.isoformat(timespec="seconds"),
        "save_id":save_id,
        "mode":record.mode, "operation":"inpaint" if record.origin else "generate",
        "output":{"file":path.relative_to(output / record.mode).as_posix(), "sha256":checksum.hex()},
        "components":components, "settings":record.settings, "prompt_included":data["include_prompt"],
    }
    if record.origin:
        manifest["edit"] = _edit(output, record, data, files)
    if record.reference_digest is not None:
        # 生成時の正規化済みPNGを再照合し、付加情報を引き継がずに画素だけを保存する。
        raw = reference.validate(dict(record.settings["reference"], image=data["reference"]))
        with Image.open(BytesIO(raw)) as image:
            files["reference.png"] = _png(inpaint.pixels(raw, image.size))
        manifest["reference"] = {"file":"reference.png", "lllite":record.weights.lllite,
                                 "sha256":sha256(files["reference.png"]).hexdigest()}
    if data["include_prompt"]:
        manifest["prompt"] = data["prompt"]
    files["conditions.json"] = (json.dumps(manifest, ensure_ascii=False, allow_nan=False, indent=2) + "\n").encode()
    base = output / "conditions" / record.mode
    for folder in (output / "conditions", base):
        folder.mkdir(exist_ok=True)
        works._check(folder, directory=True)
    target = base / (now.strftime("%Y%m%d-%H%M%S-") + save_id)
    with TemporaryDirectory(dir=base, prefix=".writing-") as temp:
        staging = Path(temp)
        for name, raw in files.items():
            with (staging / name).open("xb") as stream:
                stream.write(raw)
        publish(staging, target)
    return {"mode":record.mode, "saved":(target / "conditions.json").relative_to(output).as_posix(),
            "prompt_included":data["include_prompt"]}
