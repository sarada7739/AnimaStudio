"""画像専用ComfyUIでAnimaとSDXL系の生成・部分修正を行う。"""

from datetime import datetime
import http.client
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
from tempfile import TemporaryDirectory
import time
import uuid

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from setup_models import (FILES, OPTIONAL_FILES, INPAINT_FILES, INPAINT_NAME, ROOT,
                          FOUR_STEP_NAME, FOUR_STEP_FILES)
from hand_guides import GUIDES, append_guide
from model_catalog import catalog, preview_path, thumbnail
from runtime_errors import (BeforeQueue, CONNECTION, GenerationProblem, MissingModel, MODEL,
                            execution_problem)
import inpaint
import reference
import character
import sdxl_character


RUNTIME = ROOT / "ComfyUI_windows_portable"
PYTHON = RUNTIME / "python_embeded/python.exe"
OUTPUT = ROOT / "output"
STATE = ROOT / "var"
HOST = "127.0.0.1"
PORT = 8190
# モデルごとに対応するステップ数とCFGを固定する。外部からのパス指定は受け付けない。
VARIANTS = {
    "turbo": ("anima-turbo-v1.2b.safetensors", (8, 10, 12), 1.0),
    "int8": ("anima-turbo-v1.2b-int8convrot.safetensors", (8, 10, 12), 1.0),
    "aesthetic": ("anima-aesthetic-v1.1.safetensors", (30, 40, 50), 4.5),
    # 統合済みの再蒸留モデル。追加の高速化LoRAは不要。
    "four": (Path(FOUR_STEP_NAME).name, (4,), 1.0),
}
INPAINT_MODELS = ("turbo", "int8", "aesthetic")
ANIMA_NAMES = {"turbo":"Turbo v1.2b BF16", "int8":"Turbo v1.2b INT8",
               "aesthetic":"Aesthetic v1.1", "four":"4Step v5 INT8・試作"}


def model_profile(model):
    if not isinstance(model, str):
        raise ValueError("モデルを選び直してください。")
    if model in VARIANTS:
        _, steps, cfg = VARIANTS[model]
        return dict(id=model, name=ANIMA_NAMES[model], family="anima", steps=list(steps),
                    cfg=cfg, sampler="euler", scheduler="simple", quality_tags=False)
    if model not in catalog().models:
        raise MissingModel("選択したモデルがありません。画像スタジオを再起動して一覧を確認してください。")
    return catalog().models[model].profile


def quality_labels(model, tags):
    if not tags:
        return []
    family = model_profile(model)["family"]
    if family == "pony":
        return ["score_9", "score_8_up", "score_7_up", "score_6_up", "score_5_up", "score_4_up"]
    if family == "sdxl":
        return ["high quality", "highly detailed"]
    return ["masterpiece", "best quality"]


def asset_path(key):
    return catalog().checked(key).path


def validate_loras(model, items):
    if not isinstance(items, list) or len(items) > 8:
        raise ValueError("LoRAは最大8件まで選べます。")
    allowed = {model_profile(model)["family"]}
    if "anima" not in allowed:
        allowed.add("xl")
    selected = []
    seen = set()
    for item in items:
        if not isinstance(item, dict) or item.keys() != {"id", "strength"}:
            raise ValueError("LoRAと強度を指定してください。")
        key, strength = item["id"], item["strength"]
        if not isinstance(key, str) or key not in catalog().loras:
            raise MissingModel("選択したLoRAがありません。一覧を確認してください。")
        if key in seen or catalog().loras[key].profile["family"] not in allowed:
            raise ValueError("重複しているか、選択したモデルの系統に対応しないLoRAがあります。")
        if type(strength) not in (float, int) or not -2 <= strength <= 2:
            raise ValueError("LoRAの強度は−2〜2の数値で指定してください。")
        seen.add(key)
        selected.append(dict(id=key, strength=strength))
    return selected


def _preview(model):
    if model in VARIANTS:
        return ROOT / "studio" / ("sample.png" if model == "turbo" else f"sample-{model}.png")
    if model in catalog().models:
        return preview_path(catalog().models[model])
    return None


def model_thumbnail(model):
    if model not in VARIANTS:
        if model not in catalog().models:
            raise ValueError()
        catalog().checked(model)
    return thumbnail(_preview(model))


def public_catalog(models):
    return dict(models=[dict(model_profile(key), quality_labels=quality_labels(key, True),
                             thumbnail="/api/model-thumbnail/" + key if _preview(key) else None)
                        for key in models],
                loras=[item.profile for item in catalog().loras.values()], skipped=catalog().skipped)


def available_models():
    installed = []
    weights = FILES | OPTIONAL_FILES | FOUR_STEP_FILES
    for relative, (size, _) in FILES.items():
        path = ROOT / "models" / relative
        if not relative.startswith("diffusion_models/") and (not path.is_file() or path.stat().st_size != size):
            return list(catalog().models)
    for key, (name, _, _) in VARIANTS.items():
        relative = "diffusion_models/" + name
        path = ROOT / "models" / relative
        if path.is_file() and path.stat().st_size == weights[relative][0]:
            installed.append(key)
    return installed + list(catalog().models)


SAMPLE = (
    "anime illustration, 1woman, solo, a 28-year-old female mountain guide with windswept "
    "short dark hair, amber eyes, vivid red scarf, ivory hiking jacket, upper body, "
    "three-quarter view, she looks over her shoulder and smiles softly, standing on a wooden "
    "mountain lookout, layers of alpine peaks and a winding lake far below, peach sunset, "
    "indigo clouds, golden rim light, crisp cel shading, finely drawn background"
)


def request_json(route, data=None, *, port=None, timeout=10):
    # プロキシや外部リダイレクトを使わず、ループバックにだけ接続する。
    conn = http.client.HTTPConnection(HOST, PORT if port is None else port, timeout=timeout)
    try:
        if data is None:
            conn.request("GET", route)
        else:
            conn.request("POST", route, json.dumps(data).encode(), {"Content-Type": "application/json"})
        response = conn.getresponse()
        raw = response.read()
        if response.status != 200:
            raise RuntimeError(f"画像エンジンが要求を受理しませんでした（HTTP {response.status}）。")
        return json.loads(raw) if raw else {}
    finally:
        conn.close()


def check_gpu():
    # Windowsでは未起動ポートへの接続拒否に数秒掛かる。空きなら接続を省く。
    with socket.socket() as probe:
        try:
            probe.bind((HOST, 8188))
        except OSError:
            pass
        else:
            return
    try:
        queued = request_json("/prompt", port=8188, timeout=5)["exec_info"]["queue_remaining"]
        if type(queued) is not int or queued < 0:
            raise ValueError()
    except (OSError, http.client.HTTPException, KeyError, TypeError, RuntimeError, ValueError):
        raise BeforeQueue("video_unknown", "動画用ポートの状態を確認できません。確認できるまで画像の生成を保留します。") from None
    if queued:
        raise BeforeQueue("video", f"動画生成の処理が{queued}件残っています。GPUが空くまで画像の生成を待ちます。")


def validate(data):
    if not isinstance(data, dict):
        raise ValueError("設定を正しく読み取れません。")
    text = data.get("prompt")
    if not isinstance(text, str) or not text.strip() or len(text) > 2000:
        raise ValueError("描きたい内容を1〜2000文字で入力してください。")
    mode = data.get("mode")
    if mode not in ("general", "adult"):
        raise ValueError("生成区分を選んでください。")
    # 区分には画面で選択した値を使う。本文中の語句で区分を推測しない。
    model = data.get("model", "turbo")
    profile = model_profile(model)
    width, height = data.get("width"), data.get("height")
    steps = data.get("steps", profile["steps"][0] if model not in VARIANTS else None)
    if not all(type(v) is int for v in (width, height, steps)):
        raise ValueError("サイズとステップ数は整数で指定してください。")
    raw = data.get("raw_prompt", False)
    if type(raw) is not bool:
        raise ValueError("本文だけを送る設定を確認してください。")
    tags = data.get("quality_tags", False if raw else profile["quality_tags"])
    if type(tags) is not bool:
        raise ValueError("モデルまたは品質タグの指定を確認してください。")
    if (width, height) not in ((1024, 1024), (832, 1216), (1216, 832)) or steps not in profile["steps"]:
        raise ValueError("対応するサイズとステップ数を選んでください。")
    validate_loras(model, data.get("loras", []))
    seed = data.get("seed")
    if seed is None:
        seed = secrets.randbits(32)
    if type(seed) is not int or not 0 <= seed < 2**32:
        raise ValueError("シード値は0〜4294967295で指定してください。")
    guide = data.get("hand_guide", "none")
    if not isinstance(guide, str) or (guide != "none" and guide not in GUIDES):
        raise ValueError("手元の指定を選び直してください。")
    if raw and (guide != "none" or tags):
        raise ValueError("本文だけを送る場合は、品質タグと手元の指定を外してください。")
    text = text.strip()
    if guide != "none":
        text = append_guide(text, GUIDES[guide]["text"])
        if len(text) > 2000:
            raise ValueError("手元の指定を含めると2000文字を超えます。本文を短くしてください。")
    return text, mode, width, height, steps, seed, model, tags


def workflow(text, mode, width, height, steps, seed, model, tags, prefix, *, loras=None, raw_prompt=False):
    def node(kind, **inputs):
        return {"class_type": kind, "inputs": inputs}

    profile = model_profile(model)
    family = profile["family"]
    if family == "anima":
        graph = {
            "1": node("UNETLoader", unet_name=VARIANTS[model][0], weight_dtype="default"),
            "2": node("CLIPLoader", clip_name="qwen_3_06b_base.safetensors", type="stable_diffusion"),
            "3": node("VAELoader", vae_name="qwen_image_vae.safetensors"),
        }
        clip, vae = ["2", 0], ["3", 0]
    else:
        graph = {"1": node("CheckpointLoaderSimple", ckpt_name=catalog().checked(model).relative)}
        clip, vae = ["1", 1], ["1", 2]
    network = ["1", 0]
    # 部分修正用のノード番号（10〜26）と分けて順にモデルとCLIPを引き渡す。
    for index, item in enumerate(validate_loras(model, [] if loras is None else loras), 30):
        name = catalog().checked(item["id"]).relative
        strength = item["strength"]
        graph[str(index)] = node("LoraLoader", model=network, clip=clip, lora_name=name,
                                 strength_model=strength, strength_clip=strength)
        network, clip = [str(index), 0], [str(index), 1]
    rating = "safe, " if mode == "general" else "nsfw, anime illustration, fictional adult characters, "
    if family == "pony":
        rating = "rating_safe, " if mode == "general" else "rating_explicit, fictional adult characters, "
    quality = "".join(label + ", " for label in quality_labels(model, tags))
    negative = (node("ConditioningZeroOut", conditioning=["4", 0]) if profile["cfg"] == 1
                else node("CLIPTextEncode", clip=clip, text=""))
    return graph | {
        "4": node("CLIPTextEncode", clip=clip, text=text if raw_prompt else quality + rating + text),
        "5": negative,
        "6": node("EmptyLatentImage", width=width, height=height, batch_size=1),
        "7": node("KSampler", model=network, positive=["4", 0], negative=["5", 0],
                  latent_image=["6", 0], seed=seed, steps=steps, cfg=profile["cfg"],
                  sampler_name=profile["sampler"], scheduler=profile["scheduler"], denoise=1.0),
        "8": node("VAEDecode", samples=["7", 0], vae=vae),
        "9": node("SaveImage", images=["8", 0], filename_prefix=prefix),
    }


def inpaint_patch(data):
    """復元した修正では、照合後にパッチの構成が変わっていたら実行しない。"""
    patch = ROOT / "models" / INPAINT_NAME
    enabled = data.get("model", "turbo") in VARIANTS and patch.is_file()
    if "expected_lllite" in data and data["expected_lllite"] is not enabled:
        raise MissingModel("保存時と部分修正パッチの有無が違います。構成を戻して制作条件を再照合してください。")
    if enabled and patch.stat().st_size != INPAINT_FILES[INPAINT_NAME][0]:
        raise MissingModel("部分修正用パッチが不完全です。モデルを照合してください。")
    return enabled


def verify_png(path, size):
    with Image.open(path) as image:
        if image.format != "PNG" or image.size != size:
            raise RuntimeError("出力形式または解像度が指定と異なります。")
        image.load()
        if {"prompt", "workflow"} & image.info.keys():
            raise RuntimeError("画像にプロンプトまたはワークフローが埋め込まれています。")
        if all(lo == hi for lo, hi in image.convert("RGB").getextrema()):
            raise RuntimeError("画像が単色になっています。GPUの状態を確認してください。")


class Engine:
    # 比較試験用のプロセスだけで別の重みを参照する。画面や生成要求から指定させない。
    extra_model_paths = None

    def __init__(self):
        self.process = None
        self.first = True
        self.sdxl_character = False

    def __enter__(self):
        if not PYTHON.is_file():
            raise RuntimeError("画像用のComfyUIをセットアップしてください。")
        with socket.socket() as probe:
            try:
                probe.bind((HOST, PORT))
            except OSError:
                raise RuntimeError(f"{PORT}番は使用中です。画像スタジオの二重起動を確認してください。") from None
        for folder in (OUTPUT, STATE, STATE / "input", STATE / "user", STATE / "custom_nodes",
                       ROOT / "models/checkpoints", ROOT / "models/loras"):
            folder.mkdir(parents=True, exist_ok=True)
        catalog.cache_clear()
        if not available_models():
            raise RuntimeError("使用できるモデルがありません。models/checkpoints にSDXL系本体（.safetensors）を配置するか、Animaの本体・エンコーダー・VAEを確認してください。")
        args = [
            str(PYTHON), "-s", "-B", "ComfyUI/main.py", "--listen", HOST, "--port", str(PORT),
            "--base-directory", str(STATE), "--models-directory", str(ROOT / "models"),
            "--output-directory", str(OUTPUT), "--database-url", "sqlite:///:memory:",
            "--offline", "--disable-metadata", "--disable-all-custom-nodes", "--disable-assets",
            "--disable-auto-launch", "--disable-product-tips", "--preview-method", "none",
        ]
        nodes = character.install_node(STATE) + sdxl_character.install_node(STATE)
        if nodes:
            args.extend(["--whitelist-custom-nodes", *nodes])
        config = self.extra_model_paths if self.extra_model_paths is not None else catalog().config(STATE)
        args.extend(["--extra-model-paths-config", str(config)])
        # 標準出力にはエラー時に入力が出る可能性があるため、通常の起動では保存しない。
        self.process = subprocess.Popen(
            args, cwd=RUNTIME, env={**os.environ, "HF_HUB_OFFLINE": "1", "PYTHONUTF8": "1"},
            stdout=None if os.getenv("ANIMA_DEBUG") == "1" else subprocess.DEVNULL,
            stderr=subprocess.STDOUT,
        )
        try:
            for _ in range(480):
                if not self.alive():
                    raise RuntimeError("ComfyUIの起動に失敗しました。セットアップ状態を確認してください。")
                try:
                    info = request_json("/system_stats", timeout=2)
                except (OSError, http.client.HTTPException):
                    time.sleep(0.25)
                    continue
                if str(STATE) not in info["system"]["argv"]:
                    raise RuntimeError("画像専用のサーバーを確認できません。")
                if not any(device["type"] == "cuda" for device in info["devices"]):
                    raise RuntimeError("CUDA対応GPUを認識できません。")
                self.sdxl_character = (sdxl_character.NODE in nodes and
                                       "StudioSDXLCharacter" in request_json("/object_info/StudioSDXLCharacter"))
                return self
            raise RuntimeError("画像エンジンの起動がタイムアウトしました。")
        except BaseException:
            self.close()
            raise

    def alive(self):
        return self.process is not None and self.process.poll() is None

    def unload(self):
        if self.alive() and not self.first:
            try:
                request_json("/free", {"unload_models": True, "free_memory": True})
            except (OSError, http.client.HTTPException, RuntimeError, ValueError):
                # 待機中の接続断で画像スタジオ全体を終了させない。次の解放時に再確認する。
                raise GenerationProblem("connection", CONNECTION) from None
            self.first = True

    def close(self):
        if self.alive():
            self.process.terminate()
            self.process.wait(timeout=15)

    def __exit__(self, *_):
        self.close()

    def check_ready(self):
        """待機画面とジョブ投入直前で同じ条件を点検する。動画側は状態の取得だけ。"""
        if not self.alive():
            raise GenerationProblem("connection", CONNECTION)
        check_gpu()
        try:
            if self.first:
                free = request_json("/system_stats")["devices"][0]["vram_free"]
                if free < 7 * 1024**3:
                    raise BeforeQueue("vram_wait", f"初回読み込みには空きVRAMが7 GiB必要です。現在は{free / 1024**3:.2f} GiBです。")
            if request_json("/prompt")["exec_info"]["queue_remaining"]:
                raise BeforeQueue("busy", "画像エンジンが別の画像を処理しています。")
        except BeforeQueue:
            raise
        except (OSError, http.client.HTTPException, KeyError, IndexError, TypeError, RuntimeError, ValueError):
            raise GenerationProblem("connection", CONNECTION) from None

    def generate(self, data, *, benchmark=False, source=None):
        params = validate(data)
        _, mode, width, height, steps, seed, model, tags = params
        loras = data.get("loras", [])
        raw_prompt = data.get("raw_prompt", False)
        redraw = False
        if "reference" in data:
            if source is not None:
                raise ValueError("参照画像と部分修正は同時に指定できません。")
            ref = data["reference"]
            raw_reference = reference.validate(ref)
            redraw = ref["placement"] == "character"
            if redraw:
                if data.get("expected_lllite", False) is not False:
                    raise ValueError("人物参照の設定が変わっています。条件をもう一度照合してください。")
                if model in VARIANTS:
                    character.check()
                else:
                    sdxl_character.check()
                    if not self.sdxl_character:
                        raise MissingModel("SDXLの人物参照が未準備です。画像スタジオを再起動してください。")
        if source is not None:
            if model in VARIANTS and model not in INPAINT_MODELS:
                raise ValueError("4Stepは通常生成専用です。部分修正ではTurboかAestheticを使ってください。")
            raw_mask, original, selected = inpaint.prepare(data, source, (width, height))
        if model not in available_models():
            raise MissingModel(MODEL)
        self.check_ready()
        folder = "benchmark" if benchmark and mode == "general" else mode
        relative = f"{folder}/{datetime.now():%Y-%m-%d}"
        guide = data.get("hand_guide", "none")
        suffix = "" if guide == "none" else "_" + guide
        kind = "repair" if source is not None else ("anima" if model in VARIANTS else "sdxl")
        name = f"{kind}_{model}{'_tags' if tags else ''}{suffix}_{steps}s_{seed}_{uuid.uuid4().hex[:10]}"
        details = dict(loras=loras) if loras else {}
        if raw_prompt:
            details["raw_prompt"] = True
        if source is None and "reference" not in data:
            graph = workflow(*params, f"{relative}/{name}", loras=loras, raw_prompt=raw_prompt)
            path, seconds = self._execute(graph, relative, name, (width, height))
        else:
            # 原画とマスクは画像用ComfyUIにだけ一時的に渡し、検証済みの別名PNGのみ残す。
            with TemporaryDirectory(dir=STATE / "input", prefix="edit-") as folder, \
                    TemporaryDirectory(dir=OUTPUT, prefix="staging-") as staging:
                tmp, stage = Path(folder), Path(staging)
                graph = workflow(*params, f"{stage.name}/{name}", loras=loras, raw_prompt=raw_prompt)
                use_patch = not redraw and inpaint_patch(data)
                if redraw and model not in VARIANTS:
                    sdxl_character.patch_workflow(graph, tmp, raw_reference, ref)
                elif redraw:
                    character.patch_workflow(graph, tmp, raw_reference, ref["strength"])
                elif source is None:
                    original, protected = reference.prepare(ref, raw_reference, (width, height), tmp)
                    reference.patch_workflow(graph, tmp.name, use_patch)
                else:
                    (tmp / "source.png").write_bytes(source)
                    (tmp / "mask.png").write_bytes(raw_mask)
                    crop = inpaint.region(selected)
                    inpaint.patch_workflow(graph, tmp.name, crop, data["denoise"],
                                           inpaint.edge_radius(selected), use_patch)
                result, seconds = self._execute(graph, stage.name, name, (width, height))
                details["lllite"] = use_patch
                if source is None:
                    if not redraw:
                        reference.verify(original, protected, result)
                    details["reference"] = {k:v for k, v in ref.items() if k != "image"}
                else:
                    changed = inpaint.verify_region(original, selected, result)
                    details.update(denoise=data["denoise"], changed_pixels=changed,
                                   selected_pixels=int(selected.sum()), zoomed=crop is not None)
                path = OUTPUT / relative / result.name
                path.parent.mkdir(parents=True, exist_ok=True)
                result.rename(path)
        return dict(path=str(path), filename=path.name, seconds=seconds, seed=seed,
                    width=width, height=height, model=model, quality_tags=tags, steps=steps,
                    hand_guide=guide, **details)

    def _execute(self, graph, relative, name, size):
        start = time.perf_counter()
        try:
            job = request_json("/prompt", {"prompt": graph})["prompt_id"]
            while time.perf_counter() - start < 600:
                time.sleep(0.10)
                result = request_json(f"/history/{job}").get(job)
                if result:
                    break
            else:
                # 動画用には触れず、自分で起動したプロセスだけを停止して遅延書き込みを防ぐ。
                self.close()
                raise RuntimeError("処理が10分を超えました。スタジオを再起動してください。")
            seconds = round(time.perf_counter() - start, 3)
            request_json("/history", {"delete": [job]})
        except (OSError, http.client.HTTPException, json.JSONDecodeError, KeyError):
            self.close()
            raise GenerationProblem("connection", CONNECTION) from None
        # 初回の途中失敗でも読み込んだモデルが残ることがある。待機時の解放対象にする。
        self.first = False
        if result.get("status", {}).get("status_str") != "success":
            problem = execution_problem(result.get("status"))
            if problem.kind == "vram":
                try:
                    self.unload()
                except GenerationProblem:
                    pass
            raise problem
        image = result["outputs"]["9"]["images"][0]
        path = (OUTPUT / image["subfolder"] / image["filename"]).resolve()
        if path.parent != OUTPUT / relative or not path.name.startswith(name + "_"):
            raise RuntimeError("出力先が指定したフォルダと一致しません。")
        verify_png(path, size)
        return path, seconds
