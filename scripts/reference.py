"""参照画像内の顔と髪を指定位置に置き、周囲を新しい場面として生成する。"""

from io import BytesIO
import struct

import numpy as np
from PIL import Image

import inpaint


def validate_settings(ref):
    keys = {"x", "y", "rx", "ry", "placement", "strength"}
    if not isinstance(ref, dict) or ref.keys() != keys or ref["placement"] not in ("character", "keep", "portrait", "full"):
        raise ValueError("参照画像と人物の配置を確認してください。")
    for key, lo, hi in (("x", 0, 1), ("y", 0, 1), ("rx", .03, .5), ("ry", .03, .5), ("strength", .5, 1)):
        if type(ref[key]) not in (int, float) or not lo <= ref[key] <= hi:
            raise ValueError("顔の位置・大きさと残す強さを指定し直してください。")


def validate(ref):
    if not isinstance(ref, dict) or "image" not in ref:
        raise ValueError("参照画像を選び直してください。")
    validate_settings({k: v for k, v in ref.items() if k != "image"})
    raw = inpaint.decode_png(ref["image"], inpaint.SOURCE_LIMIT)
    size = struct.unpack(">II", raw[16:24]) if len(raw) >= 24 else (0, 0)
    if not all(32 <= n <= 1536 for n in size):
        raise ValueError("参照画像の縦横をそれぞれ32〜1536ピクセルにしてください。")
    inpaint.pixels(raw, size)
    return raw


def prepare(ref, raw, size, folder):
    """元画像の縦横比を保つ。拡大時も出力サイズの枠内だけを描画する。"""
    width, height = size
    with Image.open(BytesIO(raw)) as image:
        source = image.convert("RGB")
    x, y = ref["x"] * source.width, ref["y"] * source.height
    rx, ry = ref["rx"] * source.width, ref["ry"] * source.height
    if ref["placement"] == "keep":
        scale = min(width / source.width, height / source.height)
        cx = width / 2 + (x - source.width / 2) * scale
        cy = height / 2 + (y - source.height / 2) * scale
    else:
        full = ref["placement"] == "full"
        scale = min(height * (.076 if full else .197) / ry, width * .34 / rx)
        cx, cy = width / 2, height * (.129 if full else .28)
    if min(rx, ry) * scale < 16:
        raise ValueError("出力時の顔の範囲が小さすぎます。枠を広げるか「上半身」を選んでください。")
    left, top = x - cx / scale, y - cy / scale
    # 全身配置などで大きく縮める際は、先に面積を考慮して縮小し細い線のちらつきを防ぐ。
    if scale < .8:
        reduced = source.resize((round(source.width * scale), round(source.height * scale)), Image.Resampling.LANCZOS)
    else:
        reduced = source
    sx, sy = reduced.width / source.width, reduced.height / source.height
    frame = reduced.transform(size, Image.Transform.AFFINE, (sx/scale, 0, left*sx, 0, sy/scale, top*sy),
                             Image.Resampling.BICUBIC, fillcolor=(127, 127, 127))
    yy, xx = np.ogrid[:height, :width]
    u, v = (xx + .5) / scale + left, (yy + .5) / scale + top
    distance = np.hypot((u - x) / rx, (v - y) / ry)
    # 写っていない領域や、拡大時に見える原画の切り口は保護しない。
    edge = np.minimum(np.minimum(u, source.width - u), np.minimum(v, source.height - v))
    visible = np.clip(edge * scale / 18, 0, 1)
    def fade(inner, outer):
        t = np.clip((outer - distance) / (outer - inner), 0, 1)
        return visible * t * t * (3 - 2 * t)

    # 推論中は輪郭の外側もなじませる。最後は中心だけ元の画素に戻して目鼻の細部を守る。
    locked = fade(.75, 1.0) * ref["strength"]
    blend = fade(.72, .98) * max(0, 2 * ref["strength"] - 1)
    # 枠外の背景や服、元画像と余白の境界が新しい構図に写り込まないようにする。
    matte = Image.fromarray(np.rint(255 * fade(.99, 1.10)).astype(np.uint8))
    frame = Image.composite(frame, Image.new("RGB", size, (127, 127, 127)), matte)
    frame.save(folder / "source.png")
    for name, keep in (("mask", locked), ("blend", blend)):
        values = np.rint(255 * (1 - keep)).astype(np.uint8)
        Image.fromarray(values).save(folder / f"{name}.png")
    return np.asarray(frame), blend == 1


def patch_workflow(graph, folder, use_patch):
    # 新しい場面全体にノイズを入れ、保護範囲に近づくほど描き直すステップを減らす。
    def add(key, kind, **inputs):
        graph[key] = dict(class_type=kind, inputs=inputs)
        return [key, 0]

    image = add("10", "LoadImage", image=f"{folder}/source.png")
    mask = add("11", "LoadImageMask", image=f"{folder}/mask.png", channel="red")
    blend = add("12", "LoadImageMask", image=f"{folder}/blend.png", channel="red")
    encoded = add("13", "VAEEncode", pixels=image, vae=graph["8"]["inputs"]["vae"])
    if graph["1"]["class_type"] == "UNETLoader":
        # 特に4Stepでは、枠外に単色の潜在を残すと灰色の余白ができる。
        empty = add("18", "LatentMultiply", samples=encoded, multiplier=0.0)
        base = add("19", "LatentCompositeMasked", destination=encoded, source=empty, mask=mask,
                   x=0, y=0, resize_source=False)
    else:
        # SDXLでは元の顔の位置を構図に反映できるよう、エンコード結果をそのまま渡す。
        base = encoded
    add("6", "SetLatentNoiseMask", samples=base, mask=mask)
    model = graph["7"]["inputs"]["model"]
    if use_patch:
        patch = add("14", "ModelPatchLoader", name=inpaint.PATCH)
        model = add("15", "AnimaLLLiteApply", model=model, model_patch=patch, image=image, mask=mask,
                    strength=1.0, start_percent=0.0, end_percent=1.0)
    graph["7"]["inputs"]["model"] = add("16", "DifferentialDiffusion", model=model, strength=1.0)
    graph["9"]["inputs"]["images"] = add("17", "ImageCompositeMasked", destination=image,
                                         source=["8", 0], mask=blend, x=0, y=0, resize_source=False)


def verify(original, protected, path):
    with Image.open(path) as result:
        changed = (np.asarray(result.convert("RGB")) != original).any(axis=2)
    if (changed & protected).any() or not changed.any():
        raise RuntimeError("顔の保護または周囲の描き直しを確認できなかったため、結果を保存しませんでした。")
