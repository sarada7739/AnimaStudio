"""明示的に選択した制作条件だけを同じ区分で照合し、再開時に再検査する。"""

from base64 import b64encode
from datetime import datetime
from hashlib import sha256
import json
import re

import engine
from hand_guides import GUIDES
import inpaint
import recipe_models
import reference
import setup_models
import works


_CHARACTER_LABELS = {"character": "人物参照アダプター", "character_code": "人物参照用コード",
                     "clip_vision": "人物参照用の画像エンコーダー"}


class RestoreError(ValueError):
    """画面に出してよい案内。ファイル名・パス・本文は例外から転記しない。"""


def _require(ok):
    if not ok:
        raise RestoreError("保存した制作条件の形式や区分が一致しません。元のconditions.jsonを選んでください。")


def _digest(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{64}", value)


def query(data):
    _require(data.get("mode") in ("general", "adult"))
    if "ticket" in data:
        _require(data.keys() == {"mode", "ticket"} and isinstance(data["ticket"], str)
                 and re.fullmatch(r"[a-f0-9]{32}", data["ticket"]))
        return None
    _require(data.keys() == {"mode", "stamp", "digest"} and _digest(data["digest"])
             and isinstance(data["stamp"], str) and re.fullmatch(r"[0-9]{8}-[0-9]{6}", data["stamp"]))
    return data["stamp"], data["digest"]


def _unique(pairs):
    result = dict(pairs)
    _require(len(result) == len(pairs))
    return result


def _find(output, mode, key):
    # ブラウザーからパスや任意のJSONを受け取らず、時刻と全バイトが合う保存先を調べる。
    stamp, digest = key
    root = output / "conditions"
    matches = []
    contents = None
    try:
        for folder in (output, root, root / mode):
            works._check(folder, directory=True)
        for folder in (root / mode).glob(stamp + "-*"):
            if not re.fullmatch(stamp + "-[a-f0-9]{32}", folder.name):
                continue
            try:
                raw = works.image_bytes(root, mode, folder / "conditions.json")
            except (OSError, ValueError):
                continue
            if len(raw) <= 32768 and sha256(raw).hexdigest() == digest:
                matches.append(folder)
                contents = raw
        if matches:
            return matches, contents
    except (OSError, ValueError):
        pass
    raise RestoreError("この区分の保存先に一致する条件がありません。移動・変更・削除と区分を確認してください。")


def _model_issues(settings, components):
    # 参照先はアプリの固定表か検出済みの一覧だけから選ぶ。JSONのファイル名はパスに使わない。
    model = settings["model"]
    patch = settings.get("lllite", False)
    redraw = settings.get("reference", {}).get("placement") == "character"
    # Animaの推論コードとSDXLの画像エンコーダーを取り違えない。固定方式ではどちらも使用しない。
    parts = recipe_models.character_components(model) if redraw else ()
    _require(components.keys() & _CHARACTER_LABELS.keys() == {role for role, *_ in parts})
    issues = [_CHARACTER_LABELS[role] + "が見つかりません。" for role, path, *_ in parts if not path.is_file()]
    if model in engine.VARIANTS:
        files = {"モデル本体": "diffusion_models/" + engine.VARIANTS[model][0],
                 "テキストエンコーダー": "text_encoders/qwen_3_06b_base.safetensors",
                 "VAE": "vae/qwen_image_vae.safetensors"}
        if patch:
            files["部分修正パッチ"] = setup_models.INPAINT_NAME
        base = setup_models.ROOT / "models"
        issues.extend(label + "が見つかりません。" for label, path in files.items() if not (base / path).is_file())
        if not redraw and "lllite" in settings and not patch and (base / setup_models.INPAINT_NAME).is_file():
            issues.append("保存時はパッチなしですが、現在は部分修正パッチが有効です。")
    if not issues:
        try:
            current = recipe_models.verify(recipe_models.snapshot(
                model, patch, settings.get("loras"), character_adapter=redraw))
        except (OSError, ValueError):
            issues.append("モデル・LoRA・補助ファイルを照合できません。ファイルの有無、サイズとSHA-256を確認してください。")
        else:
            _require(components.keys() == current.keys())
            for role, label in (("model","モデル本体"), ("text_encoder","テキストエンコーダー"),
                                ("vae","VAE"), ("patch","部分修正パッチ"), ("loras","LoRA"),
                                *_CHARACTER_LABELS.items()):
                if role in current and current[role] != components[role]:
                    issues.append(label + "の版・ファイル名・SHA-256が保存時と一致しません。")
    return issues


def _settings(doc, mode, issues):
    data = doc["settings"]
    model = doc["components"]["model"]["key"]
    _require(isinstance(model, str))
    try:
        profile = engine.model_profile(model)
    except (OSError, KeyError, ValueError):
        raise RestoreError("保存時のモデルが見つかりません。使用したモデルの版と配置を確認してください。") from None
    if isinstance(data["hand_guide"], str) and data["hand_guide"] != "none" and data["hand_guide"] not in GUIDES:
        raise RestoreError("保存時の手元の指定が現在のスタジオにありません。")
    keys = {"seed", "width", "height", "steps", "quality_tags", "hand_guide", "cfg",
            "sampler", "scheduler", "rating", "quality_labels"}
    if "raw_prompt" in data:
        keys.add("raw_prompt")
        _require(data["raw_prompt"] is True and data["quality_tags"] is False and data["hand_guide"] == "none")
    if "reference" in doc:
        keys.add("reference")
        _require(doc["operation"] == "generate")
        reference.validate_settings(data["reference"])
    if data["hand_guide"] != "none":
        keys.add("hand_guide_sha256")
    if model not in engine.VARIANTS:
        keys.add("family")
        if data["family"] != profile["family"]:
            issues.append("モデルの系統が保存時と一致しません。")
    if "loras" in data:
        keys.add("loras")
        try:
            selected = engine.validate_loras(model, data["loras"])
        except (OSError, KeyError, ValueError):
            raise RestoreError("保存時のLoRAを使用できません。ファイルの有無、系統と強度を確認してください。") from None
        _require(selected and selected == data["loras"])
    _require(data.keys() == keys and type(data["seed"]) is int)
    prompt = doc.get("prompt")
    if doc["prompt_included"]:
        _require(isinstance(prompt, str) and prompt == prompt.strip())
        prompt.encode("utf-8")
    # 入力が未保存の場合だけ仮の短い文字列で既存の設定検査を通す。復元・送信には使わない。
    request = dict(data, mode=mode, model=model, prompt=prompt if prompt is not None else "確認")
    # 参照画像は同じ保存先から取得し、顔の範囲・強度と合わせて別に検査する。
    request.pop("reference", None)
    engine.validate(request)
    _require(data["rating"] == ("none" if data.get("raw_prompt") else "safe" if mode == "general" else "nsfw"))
    if (type(data["cfg"]) not in (float, int) or any(data[k] != profile[k] for k in ("cfg","sampler","scheduler"))
            or data["quality_labels"] != engine.quality_labels(model, data["quality_tags"])):
        issues.append("CFG・サンプラー・スケジューラーまたは品質タグの内容が現在の仕様と異なります。")
    if data["hand_guide"] != "none":
        current = sha256(GUIDES[data["hand_guide"]]["text"].encode()).hexdigest()
        if current != data["hand_guide_sha256"]:
            issues.append("手元の指定に追加する文が保存時から変わっています。")
    fields = ("seed","width","height","steps","quality_tags","hand_guide","loras","raw_prompt","reference")
    return dict(model=model, **{k:data[k] for k in fields if k in data})


def _image(root, mode, path, expected, size, label, messages, *, edit=None):
    _require(_digest(expected))
    try:
        raw = works.image_bytes(root, mode, path)
        if sha256(raw).hexdigest() != expected:
            messages.append(label + "のSHA-256が保存時と一致しません。")
            return None
        selected = inpaint.pixels(raw, size, mask=edit is not None)
        if edit and (len(raw) > inpaint.MASK_LIMIT or type(edit["selected_pixels"]) is not int
                     or int(selected.sum()) != edit["selected_pixels"] or inpaint.region(selected) != edit["crop"]
                     or inpaint.edge_radius(selected) != edit["edge_radius"]):
            messages.append("マスクの選択範囲または境界処理が保存時と一致しません。")
            return None
        return raw
    except FileNotFoundError:
        messages.append(label + "が見つかりません。")
    except (ValueError, OSError):
        messages.append(label + "の形式・寸法・保存場所を確認してください。")
    return None


def _reference(root, mode, folder, meta, settings, issues):
    _require(meta.keys() == {"file","sha256","lllite"} and meta["file"] == "reference.png"
             and _digest(meta["sha256"]) and type(meta["lllite"]) is bool
             and (settings["model"] in engine.VARIANTS or not meta["lllite"]))
    if settings["reference"]["placement"] == "character":
        _require(not meta["lllite"])
    settings["lllite"] = meta["lllite"]
    try:
        raw = works.image_bytes(root, mode, folder / "reference.png")
        if sha256(raw).hexdigest() != meta["sha256"]:
            issues.append("参照画像のSHA-256が保存時と一致しません。")
            return None
        ref = dict(settings["reference"], image=inpaint.DATA_PREFIX + b64encode(raw).decode("ascii"))
        reference.validate(ref)
        return ref
    except FileNotFoundError:
        issues.append("参照画像が見つかりません。")
    except (ValueError, OSError):
        issues.append("参照画像の形式・寸法・保存場所と顔の範囲や強度を確認してください。")
    return None


def _inspect(output, mode, key, apply):
    matches, raw = _find(output, mode, key)
    doc = json.loads(raw.decode("utf-8"), object_pairs_hook=_unique)
    _require(isinstance(doc, dict))
    if "save_id" in doc:
        # JSONの値をパスとして組み立てず、確認済みのフォルダ名と比較する。
        folder = next((p for p in matches if p.name.removeprefix(key[0] + "-") == doc["save_id"]), None)
        if folder is None:
            raise RestoreError("保存時の識別子とフォルダ名が一致しません。元のフォルダ名に戻してください。")
    elif len(matches) == 1:
        folder = matches[0]
    else:
        raise RestoreError("同じ時刻・内容の旧形式の条件が複数あります。保存先に元の一組だけを残して再照合してください。")
    _require(doc["format"] == "anima-studio.conditions" and type(doc["version"]) is int and doc["version"] == 1
             and doc["mode"] == mode and doc["operation"] in ("generate", "inpaint")
             and type(doc["prompt_included"]) is bool and doc["prompt_included"] == ("prompt" in doc)
             and (doc["operation"] == "inpaint") == ("edit" in doc)
             and datetime.fromisoformat(doc["saved_at"]).strftime("%Y%m%d-%H%M%S") == key[0])
    issues, warnings = [], []
    settings = _settings(doc, mode, issues)
    # APIで保存されたWindowsの改行はブラウザーの入力欄でLFに揃う。
    if "\r" in doc.get("prompt", ""):
        warnings.append("保存された本文の改行は画面でLFに変換されます。")
    size = (settings["width"], settings["height"])
    edit = doc.get("edit")
    if "edit" in doc:
        anima = settings["model"] in engine.VARIANTS
        _require((settings["model"] in engine.INPAINT_MODELS if anima else edit["lllite"] is False)
                 and type(edit["lllite"]) is bool
                 and type(edit["denoise"]) in (float, int) and 0.25 <= edit["denoise"] <= 1
                 and edit["source"]["file"] == "source.png" and edit["mask"]["file"] == "mask.png"
                 and edit["source"]["kind"] in ("studio", "sample", "external")
                 and _digest(edit["source"]["input_sha256"]))
        settings.update(denoise=edit["denoise"], lllite=edit["lllite"])
        root = output / "conditions"
        source = _image(root, mode, folder / "source.png", edit["source"]["sha256"], size, "原画", issues)
        mask = _image(root, mode, folder / "mask.png", edit["mask"]["sha256"], size, "マスク", issues, edit=edit)
    if "reference" in doc:
        ref = _reference(output / "conditions", mode, folder, doc["reference"], settings, issues)
    name = doc["output"]["file"]
    prefix = "repair" if edit else "anima" if settings["model"] in engine.VARIANTS else "sdxl"
    _require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}/" + prefix + r"_[a-z0-9_]+\.png", name)
             or (output != engine.ROOT / "output" and re.fullmatch(r"test-[0-9]+\.png", name)))
    # 旧出力は再生成の入力ではない。失われていても、保存済みの条件と原画から再開できる。
    _image(output, mode, output / mode / name, doc["output"]["sha256"], size, "当時の出力PNG", warnings)
    issues.extend(_model_issues(settings, doc["components"]))
    result = dict(mode=mode, settings=settings, prompt_included=doc["prompt_included"],
                  issues=issues, warnings=warnings, operation=doc["operation"])
    if apply:
        if issues:
            raise RestoreError(" ".join(issues))
        result["prompt"] = doc.get("prompt", "")
        if edit:
            result.update(source=b64encode(source).decode("ascii"), mask=b64encode(mask).decode("ascii"))
        if "reference" in doc:
            result["reference"] = ref
    return result


def inspect(output, mode, key, *, apply=False):
    try:
        return _inspect(output, mode, key, apply)
    except RestoreError:
        raise
    except (OSError, ValueError, KeyError, AttributeError, TypeError, OverflowError, RecursionError):
        raise RestoreError("制作条件の内容を確認できません。保存時のJSON・区分・モデル・設定を確認してください。") from None
