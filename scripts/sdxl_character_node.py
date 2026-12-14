"""SDXLの交差注意に顔の特徴を加える。ファイルは起動時に指定された2件だけを開く。"""

import torch
import torch.nn.functional as F
from safetensors.torch import load_file

import comfy.clip_vision
import comfy.model_management as mm
from comfy.ldm.modules.attention import optimized_attention


def image_tokens(features, weights):
    # ViT-Hの特徴を16個の画像トークンへ変換。先頭は顔、次は無条件側。
    def norm(x, name):
        return F.layer_norm(x, (x.shape[-1],), weights[name + ".weight"], weights[name + ".bias"])

    def linear(x, name):
        return F.linear(x, weights[name + ".weight"], weights.get(name + ".bias"))

    def heads(x):
        return x.reshape(x.shape[0], x.shape[1], 20, 64).transpose(1, 2)

    x = linear(features, "proj_in")
    z = weights["latents"].expand(x.shape[0], -1, -1)
    for i in range(4):
        name = f"layers.{i}.0."
        faces = norm(x, name + "norm1")
        query = norm(z, name + "norm2")
        q = linear(query, name + "to_q")
        k, v = linear(torch.cat((faces, query), dim=1), name + "to_kv").chunk(2, dim=-1)
        attended = F.scaled_dot_product_attention(heads(q), heads(k), heads(v))
        z = z + linear(attended.transpose(1, 2).reshape_as(z), name + "to_out")
        ff = f"layers.{i}.1."
        z = z + linear(F.gelu(linear(norm(z, ff + "0"), ff + "1")), ff + "3")
    return norm(linear(z, "proj_out"), "norm_out")


def blocks():
    # 配布重みはエンコーダー、デコーダー、中央の順。合計70か所。
    for kind, depths in (("input", {4:2, 5:2, 7:10, 8:10}),
                         ("output", {0:10, 1:10, 2:10, 3:2, 4:2, 5:2}),
                         ("middle", {0:10})):
        for block, depth in depths.items():
            for layer in range(depth):
                yield kind, block, layer


def face_attention(key, value, weight):
    # 計算済みの小さな鍵と値だけを持たせる。CFGの同時処理と分割処理の両方に対応。
    def apply(q, k, v, options):
        heads = options["n_heads"]
        result = optimized_attention(q, k, v, heads)
        order = options["cond_or_uncond"]
        count = q.shape[0] // len(order)

        def batch(pair):
            return torch.cat([pair[i:i+1].expand(count, -1, -1) for i in order]).to(q)

        return result + weight * optimized_attention(q, batch(key), batch(value), heads)
    return apply


class StudioSDXLCharacter:
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {"model": ("MODEL",), "image": ("IMAGE",),
                             "strength": ("FLOAT", {"default": 0.85, "min": 0.5, "max": 1.0})}}

    RETURN_TYPES = ("MODEL",)
    FUNCTION = "attach"
    CATEGORY = "studio"

    def attach(self, model, image, strength):
        vision = comfy.clip_vision.load(VISION_FILE)
        # 正規化後がおよそゼロになる中立色を無条件側に使う。
        neutral = image.new_tensor(vision.image_mean).expand_as(image[:1])
        pair = torch.cat((image[:1], neutral))
        try:
            features = vision.encode_image(pair).penultimate_hidden_states
        finally:
            # 特徴抽出後はViT-Hだけを解放し、通常生成のメモリに余裕を残す。
            mm.unload_model_and_clones(vision.patcher)
        del vision
        device = mm.get_torch_device()
        weights = load_file(ADAPTER_FILE)
        projection = {k.removeprefix("image_proj."): t.to(device, torch.float32)
                      for k, t in weights.items() if k.startswith("image_proj.")}
        tokens = image_tokens(features.to(device, torch.float32), projection)
        del projection
        patched = model.clone()
        # 参照の正面向きが文章の指示を上書きしすぎないようにする。
        scale = 0.40 * strength
        for i, block in enumerate(blocks()):
            def project(kind):
                matrix = weights[f"ip_adapter.{2 * i + 1}.to_{kind}_ip.weight"]
                return F.linear(tokens, matrix.to(device, torch.float32)).half()
            attention = face_attention(project("k"), project("v"), scale)
            patched.set_model_attn2_replace(attention, *block)
        return (patched,)


NODE_CLASS_MAPPINGS = {"StudioSDXLCharacter": StudioSDXLCharacter}
