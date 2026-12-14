"""参照画像から、別の場面でも引き継げる人物の特徴と服装を個別に推定する。"""

import csv
import hashlib
import json
from pathlib import Path
import struct
import subprocess
import sys
from threading import Lock

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
import inpaint
from setup_traits import FILES, LIB, MODEL, TAGS


SIDE = 448
_busy = Lock()
_missing = "特徴推定用のファイルを確認できません。PCで同梱Pythonの scripts/setup_traits.py を実行してください。"

# 一般タグのうち、固定しやすい外見と衣類だけを使う。キャラクター名、人数、構図や表情は含めない。
COLORS = """black white grey brown red blue green yellow purple orange pink aqua blonde
            light_brown light_blue dark_blue silver gold""".split()
HAIR_LENGTH = "short_hair medium_hair long_hair very_short_hair very_long_hair absurdly_long_hair".split()
BUILD = "skinny plump petite muscular fat".split()
CHEST = "flat_chest small_breasts medium_breasts large_breasts huge_breasts gigantic_breasts".split()
DETAILS = """
    multicolored_hair two-tone_hair streaked_hair split-color_hair gradient_hair colored_inner_hair hair_between_eyes
    swept_bangs parted_bangs blunt_bangs short_bangs long_bangs braided_bangs asymmetrical_bangs
    hair_over_one_eye hair_over_eyes bob_cut hime_cut drill_hair spiked_hair messy_hair ahoge
    straight_hair wavy_hair curly_hair asymmetrical_hair short_hair_with_long_locks
    braid twin_braids single_braid side_braid french_braid crown_braid
    ponytail high_ponytail low_ponytail side_ponytail braided_ponytail
    hair_bun double_bun single_side_bun twintails low_twintails short_twintails
    beard mustache beard_stubble sideburns thick_eyebrows thick_lips freckles
    mole mole_under_eye mole_under_mouth mole_on_cheek scar scar_on_face scar_across_eye
    heterochromia multicolored_eyes slit_pupils ringed_eyes pointy_ears animal_ears
    cat_ears rabbit_ears fox_ears wolf_ears dog_ears horse_ears horns demon_horns dragon_horns
    cat_tail rabbit_tail fox_tail wolf_tail dog_tail horse_tail dragon_tail demon_tail
    wings angel_wings demon_wings bat_wings halo tattoo arm_tattoo facial_tattoo
    tan abs narrow_waist wide_hips thick_thighs
    glasses round_eyewear black-framed_eyewear red-framed_eyewear semi-rimless_eyewear
    hair_ornament hair_bow hairpin hairclip hair_bobbles hair_ribbon hair_flower hairband
    butterfly_hair_ornament star_hair_ornament x_hair_ornament hair_tubes hair_rings
    earrings hoop_earrings single_earring ear_piercing necklace pendant choker eyepatch
""".split()
GARMENTS = """
    shirt blouse dress skirt jacket coat sweater cardigan hoodie vest blazer cloak cape capelet
    pants jeans shorts suit waistcoat kimono yukata robe leotard bodysuit armor swimsuit bikini
    one-piece_swimsuit tank_top camisole tube_top t-shirt bra panties lingerie apron
    hat headwear hood headdress beret veil headband gloves scarf necktie neckerchief bowtie bow
    ribbon sailor_collar belt sash boots shoes footwear socks thighhighs pantyhose
""".split()
STYLES = """
    short_sleeves long_sleeves detached_sleeves sleeveless turtleneck collared_shirt
    pleated_skirt plaid_skirt miniskirt pencil_skirt frills lace_trim fur_trim
    school_uniform serafuku military_uniform uniform maid china_dress evening_gown
    wedding_dress lab_coat leather_jacket denim_jacket sports_bra thigh_boots high_heels sneakers
    knee_boots kneehighs garter_belt shoulder_armor fingerless_gloves elbow_gloves
    wrist_cuffs witch_hat straw_hat peaked_cap baseball_cap santa_hat
""".split()


def _join(names):
    # 本文や新しい場面の指定が入る余地を残し、単語の途中で切らない。
    result = []
    for name in names:
        if name and name not in result:
            if len(", ".join(result + [name])) > 240:
                break
            result.append(name)
    return ", ".join(result).replace("_", " ")


def describe(scores):
    """競合する色や長さは確率の高い方を採用。推定できない項目は空欄にする。"""
    def ranked(names, threshold=.35):
        return sorted((name for name in names if scores.get(name, 0) >= threshold),
                      key=scores.get, reverse=True)

    def best(names, threshold=.35):
        return next(iter(ranked(names, threshold)), "")

    def colors(item):
        return ranked((f"{color}_{item}" for color in COLORS), .28)

    def specific(names):
        # 例として、ポニーテールの位置が分かる時は一般的な髪型のタグを省く。
        return [name for name in names if not any(other.endswith("_" + name) for other in names)]

    two_colors = best(("multicolored_hair", "two-tone_hair", "split-color_hair", "streaked_hair", "gradient_hair"))
    eye_colors = best(("heterochromia", "multicolored_eyes"))
    skin = ranked(("dark_skin", "very_dark_skin", "deep_skin", "pale_skin")) + colors("skin")
    traits = [*colors("hair")[:2 if two_colors else 1],
              *specific(ranked(HAIR_LENGTH, .28))[:1],
              *colors("eyes")[:2 if eye_colors else 1], *specific(skin)[:1],
              best(BUILD), best(CHEST, .5)]
    details = ranked(DETAILS)
    for accessory in ("hairband", "choker", "earrings", "horns"):
        details.extend(colors(accessory)[:1])
    if "animal_ears" in details and any(name.endswith("_ears") and name not in ("animal_ears", "pointy_ears")
                                       for name in details):
        details.remove("animal_ears")
    traits.extend(specific(details))

    # 同じ衣類の色付きタグと一般名は一つにまとめる。コートとジャケットの二重指定を防ぐ。
    clothes = {name: scores[name] for name in ranked(STYLES)}
    for garment in GARMENTS:
        variants = colors(garment)
        score = scores.get(garment, 0)
        if variants or score >= .35:
            item = variants[0] if variants else garment
            clothes[item] = max(score, scores[item])
    outfit = []
    for item in sorted(clothes, key=clothes.get, reverse=True):
        if item.split("_")[-1] in ("jacket", "coat") and any(x.split("_")[-1] in ("jacket", "coat") for x in outfit):
            continue
        outfit.append(item)
    return dict(traits=_join(traits), outfit=_join(specific(outfit)))


def prepare(image):
    raw = inpaint.decode_png(image, inpaint.SOURCE_LIMIT)
    size = struct.unpack(">II", raw[16:24]) if len(raw) >= 24 else (0, 0)
    if not all(32 <= n <= 1536 for n in size):
        raise ValueError("参照画像の縦横をそれぞれ32〜1536ピクセルにしてください。")
    # WDの前処理に合わせ、余白を白くしてから縮小する。画素値は0〜255のBGR順。
    rgb = inpaint.pixels(raw, size)
    side = max(size)
    canvas = Image.new("RGB", (side, side), "white")
    canvas.paste(Image.fromarray(rgb), ((side - size[0]) // 2, (side - size[1]) // 2))
    return np.asarray(canvas.resize((SIDE, SIDE), Image.Resampling.BICUBIC))[:, :, ::-1].tobytes()


def extract(data):
    if not isinstance(data, dict) or data.keys() != {"image"}:
        raise ValueError("人物の参照画像を1枚選び直してください。")
    if not _busy.acquire(blocking=False):
        raise RuntimeError("別の参照画像から特徴を推定中です。少し待ってからもう一度お試しください。")
    try:
        pixels = prepare(data["image"])
        if not (LIB / "onnxruntime").is_dir() or not all(path.is_file() for path in FILES):
            raise RuntimeError(_missing)
        # 別プロセスでCPUだけを使い、処理ごとにモデルを解放する。画像ファイルや履歴は作らない。
        result = subprocess.run([sys.executable, "-s", "-B", "-X", "utf8", str(Path(__file__).resolve()), "--worker"],
                                input=pixels, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=45,
                                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        if result.returncode:
            raise RuntimeError(_missing if result.returncode == 2 else "PC内で人物の特徴を推定できませんでした。")
        return json.loads(result.stdout)
    except subprocess.TimeoutExpired:
        raise RuntimeError("特徴の推定に時間がかかっています。PCの負荷を確認してもう一度お試しください。") from None
    except (OSError, UnicodeError, json.JSONDecodeError):
        raise RuntimeError("特徴推定用の環境を確認してください。") from None
    finally:
        _busy.release()


def worker():
    for path, digest in FILES.items():
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != digest:
                sys.exit(2)
    sys.path.insert(0, str(LIB))
    import onnxruntime as ort
    ort.disable_telemetry_events()
    options = ort.SessionOptions()
    options.intra_op_num_threads = 4
    model = ort.InferenceSession(str(MODEL), options, providers=["CPUExecutionProvider"])
    tensor = np.frombuffer(sys.stdin.buffer.read(), dtype=np.uint8).reshape(1, SIDE, SIDE, 3).astype(np.float32)
    values = model.run(None, {model.get_inputs()[0].name: tensor})[0][0]
    with TAGS.open(encoding="utf-8", newline="") as file:
        scores = {row["name"]: float(score) for row, score in zip(csv.DictReader(file), values, strict=True)
                  if row["category"] == "0"}
    print(json.dumps(describe(scores)))


if __name__ == "__main__" and sys.argv[1:] == ["--worker"]:
    worker()
