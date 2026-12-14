"""画像生成の失敗を、入力や外部応答を含まない案内に変換する。"""

import errno
import http.client


class GenerationProblem(RuntimeError):
    def __init__(self, kind, message):
        super().__init__(message)
        self.kind = kind

    def report(self):
        # 自動再送できるのは、画像エンジンにジョブを渡す前に止めた場合だけ。
        return {"error": str(self), "kind": self.kind, "waiting": isinstance(self, BeforeQueue)}


class BeforeQueue(GenerationProblem):
    """動画利用中や初回のVRAM不足で、まだ生成を始めていない。"""


class MissingModel(ValueError):
    """利用者が選択したモデルに必要なファイルがない。"""


STORAGE = "保存先の空き容量が不足しています。出力先と一時フォルダの空きを確保し、保存済みPNGを確認してください。"
CONNECTION = "画像エンジンとの接続が切れました。スタジオを再起動し、再生成の前に保存先を確認してください。"
MODEL = "モデルを読み込めません。使用する本体・エンコーダー・VAE・修正パッチの版とファイルを照合してください。"


def io_problem(error):
    if getattr(error, "errno", None) in (errno.ENOSPC, getattr(errno, "EDQUOT", -1)) or getattr(error, "winerror", None) in (39, 112):
        return GenerationProblem("storage", STORAGE)
    if isinstance(error, (ConnectionError, TimeoutError, http.client.HTTPException)):
        return GenerationProblem("connection", CONNECTION)
    return GenerationProblem("io", "ファイルを読み書きできません。保存先とアクセス権を確認してください。")


def execution_problem(status):
    """エラーの種類と短い説明だけを見る。画像・入力・トレースバックは返さない。"""
    messages = status.get("messages") if isinstance(status, dict) else None
    for item in messages if isinstance(messages, list) else ():
        if not isinstance(item, list) or len(item) != 2 or item[0] != "execution_error" or not isinstance(item[1], dict):
            continue
        detail = item[1]
        text = (str(detail.get("exception_type", "")) + " " + str(detail.get("exception_message", ""))[:512]).lower()
        if any(key in text for key in ("no space left", "errno 28", "disk full", "winerror 112", "winerror 39", "空き領域")):
            return GenerationProblem("storage", STORAGE)
        if any(key in text for key in ("outofmemoryerror", "out of memory", "allocation on device", "cuda_error_out_of_memory")):
            return GenerationProblem("vram", "生成中にVRAMが不足しました。ほかのGPU処理の終了を待ち、INT8の使用も検討してください。")
        if detail.get("node_type") == "LoraLoader":
            return GenerationProblem("model", "LoRAを読み込めません。対応系統とファイルを確認し、1件ずつ試してください。")
        if detail.get("node_type") in ("UNETLoader", "CLIPLoader", "VAELoader", "ModelPatchLoader", "CheckpointLoaderSimple") or "safetensor" in text:
            return GenerationProblem("model", MODEL)
    return GenerationProblem("execution", "画像生成に失敗しました。画像エンジンと設定を確認してください。")
