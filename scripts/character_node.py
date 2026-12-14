# この部分は起動時に照合したアダプターの推論コードに続けて読み込む。
class StudioAnimaCharacter(AnimaRefAdapter):
    @classmethod
    def INPUT_TYPES(cls):
        return {"required": {
            "model": ("MODEL",), "vae": ("VAE",), "image": ("IMAGE",),
            "strength": ("FLOAT", {"min": .5, "max": 1., "default": .85}),
            "cfg": ("FLOAT", {"min": 1., "max": 6., "default": 1.}),
        }}

    RETURN_TYPES = ("MODEL",)
    FUNCTION = "apply"
    CATEGORY = "Anima Studio"

    def apply(self, model, vae, image, strength, cfg):
        # LoRAは1組だけ保持し、参照あり・なしの予測差で人物への寄せ方を変える。
        guidance = round((.5 + (strength - .5) / .7) * cfg, 3)
        # 極端な縦横比で拡大しすぎないよう面積の上限を決める。
        height, width = image.shape[1:3]
        area = min(.75, 4 * min(height, width) / max(height, width))
        return self._apply_legacy(model, vae, image, WEIGHT_FILE, guidance, "none", 1., .8, area)


NODE_CLASS_MAPPINGS = {"StudioAnimaCharacter": StudioAnimaCharacter}
