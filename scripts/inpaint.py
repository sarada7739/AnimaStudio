"""手描きの選択範囲を検証し、ComfyUIの標準ノードで部分修正する。"""

import base64
import binascii
from io import BytesIO
import struct

import numpy as np
from PIL import Image
from setup_models import INPAINT_NAME


SOURCE_LIMIT = 8 * 1024**2
MASK_LIMIT = 6 * 1024**2
DATA_PREFIX = "data:image/png;base64,"
PATCH = INPAINT_NAME.rsplit("/", 1)[1]


def decode_png(value, limit):
    if not isinstance(value, str) or not value.startswith(DATA_PREFIX):
        raise ValueError("PNG形式で読み込んでください。")
    body = value[len(DATA_PREFIX):]
    if not body or len(body) > ((limit + 2) // 3) * 4:
        raise ValueError("PNGのサイズが上限を超えているか、空です。")
    try:
        raw = base64.b64decode(body, validate=True)
    except (binascii.Error, ValueError):
        raise ValueError("PNGの送信データが壊れています。") from None
    if len(raw) > limit:
        raise ValueError("PNGのサイズが上限を超えています。")
    return raw


def pixels(raw, size, *, mask=False):
    # 展開前に形式と寸法を確認する。元の色や画素配置が変わる変換は行わない。
    if (len(raw) < 33 or raw[:16] != b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR"
            or struct.unpack(">II", raw[16:24]) != size or raw[24] != 8
            or raw[25] not in (2, 6)):
        raise ValueError("元画像とマスクには指定解像度の8ビットRGBまたはRGBAのPNGが必要です。")
    try:
        with Image.open(BytesIO(raw), formats=["PNG"]) as image:
            image.verify()
        with Image.open(BytesIO(raw), formats=["PNG"]) as image:
            if (getattr(image, "is_animated", False) or image.getexif().get(274, 1) != 1
                    or "transparency" in image.info):
                raise ValueError()
            array = np.asarray(image)
            if array.shape[2] == 4 and np.any(array[:, :, 3] != 255):
                raise ValueError()
    except (OSError, SyntaxError, ValueError, struct.error, Image.DecompressionBombError):
        raise ValueError("破損、透過、回転情報のない静止画PNGを選んでください。") from None
    rgb = array[:, :, :3]
    if not mask:
        return rgb
    if np.any(rgb[:, :, 0] != rgb[:, :, 1]) or np.any(rgb[:, :, 0] != rgb[:, :, 2]):
        raise ValueError("マスクは白黒で指定してください。")
    selected = rgb[:, :, 0] > 0
    if not selected.any() or selected.all():
        raise ValueError("画像の一部分だけをブラシで塗ってください。")
    return selected


def region(selected):
    """手元が小さければ周囲を含めた正方形を取り、顔など広い指定は全画面で処理する。"""
    height, width = selected.shape
    xs = np.flatnonzero(selected.any(axis=0))
    ys = np.flatnonzero(selected.any(axis=1))
    extent = max(int(xs[-1] - xs[0]) + 1, int(ys[-1] - ys[0]) + 1)
    side = max(448, ((extent * 2 + 63) // 64) * 64)
    if side >= min(width, height, 896):
        return None
    x = max(0, min(width - side, (int(xs[0] + xs[-1]) + 1 - side) // 2))
    y = max(0, min(height - side, (int(ys[0] + ys[-1]) + 1 - side) // 2))
    return dict(x=x, y=y, width=side, height=side)


def prepare(data, source, size):
    strength = data.get("denoise")
    if type(strength) not in (float, int) or not 0.25 <= strength <= 1.0:
        raise ValueError("修正強度は0.25〜1.00の範囲で指定してください。")
    if len(source) > SOURCE_LIMIT:
        raise ValueError("元画像は8 MiB以下にしてください。")
    raw_mask = decode_png(data.get("mask"), MASK_LIMIT)
    original = pixels(source, size)
    selected = pixels(raw_mask, size, mask=True)
    return raw_mask, original, selected


def edge_radius(selected):
    # 細いストロークはぼかしで消えないよう、白の面積と輪郭長から幅を見積もる。
    pixels = int(selected.sum())
    perimeter = (np.count_nonzero(selected[1:] != selected[:-1])
                 + np.count_nonzero(selected[:, 1:] != selected[:, :-1]))
    # 小さいマスクでは除算結果がNumPy整数になるため、JSON送信できる組み込み整数に揃える。
    return int(max(1, min(16, pixels // max(1, 2 * perimeter))))


def patch_workflow(graph, folder, crop, strength, radius, use_patch=False):
    """修正領域を広げて推論し、最終合成では元の選択境界を厳守する。"""
    def add(key, kind, **inputs):
        graph[key] = dict(class_type=kind, inputs=inputs)
        return [key, 0]

    original = add("10", "LoadImage", image=f"{folder}/source.png")
    mask = add("11", "LoadImageMask", image=f"{folder}/mask.png", channel="red")
    context = original
    if crop:
        context = add("12", "ImageCrop", image=original, **crop)
        mask = add("13", "CropMask", mask=mask, **crop)
        context = add("14", "ImageScale", image=context, upscale_method="lanczos",
                      width=896, height=896, crop="disabled")
    # ノイズマスクはサンプラーが潜在の解像度へ補間する。
    expanded = add("15", "GrowMask", mask=mask, expand=3, tapered_corners=True)
    # 境界近くでは元の形を残し、中心を優先してノイズを入れる。
    noise = add("21", "ImageBlur", image=expanded, blur_radius=radius, sigma=0.6)
    latent = add("16", "VAEEncode", pixels=context, vae=graph["8"]["inputs"]["vae"])
    add("6", "SetLatentNoiseMask", samples=latent, mask=noise)
    model = graph["7"]["inputs"]["model"]
    if use_patch:
        patch = add("25", "ModelPatchLoader", name=PATCH)
        model = add("26", "AnimaLLLiteApply", model=model, model_patch=patch, image=context,
                    mask=mask, strength=1.0, start_percent=0.0, end_percent=1.0)
    graph["7"]["inputs"]["model"] = add("22", "DifferentialDiffusion", model=model, strength=1.0)
    graph["7"]["inputs"]["denoise"] = strength
    decoded = ["8", 0]
    if crop:
        decoded = add("17", "ImageScale", image=decoded, upscale_method="area",
                      width=crop["width"], height=crop["height"], crop="disabled")
    blur = add("18", "ImageBlur", image=mask, blur_radius=radius, sigma=0.5)
    # 境目での色の段差を抑える。最後に元マスクを必ず掛け、塗っていない場所は完全に保護する。
    soft = add("23", "MaskComposite", destination=blur, source=blur, operation="multiply", x=0, y=0)
    soft = add("24", "MaskComposite", destination=soft, source=soft, operation="multiply", x=0, y=0)
    inner = add("19", "MaskComposite", destination=mask, source=soft, operation="multiply", x=0, y=0)
    result = add("20", "ImageCompositeMasked", destination=original, source=decoded, mask=inner,
                 x=crop["x"] if crop else 0, y=crop["y"] if crop else 0, resize_source=False)
    graph["9"]["inputs"]["images"] = result


def verify_region(original, selected, result_path):
    with Image.open(result_path) as image:
        edited = np.asarray(image)
        if image.mode != "RGB" or edited.shape != original.shape:
            raise RuntimeError("部分修正後の画像形式または解像度が変わりました。")
        changed = (original != edited).any(axis=2)
    if (changed & ~selected).any():
        raise RuntimeError("選択範囲の外に変化を検出したため、修正結果を保存しませんでした。")
    count = int(changed.sum())
    if not count:
        raise RuntimeError("変化がありません。範囲を広げるか、修正強度を上げてください。")
    return count
