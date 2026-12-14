"""導入した環境で画像スタジオを開けるか調べる。入力・履歴には触れない。"""

from pathlib import Path
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    import torch
    import studio
    import engine
except (ImportError, OSError) as exc:
    sys.exit(f"実行環境の読込に失敗しました。Visual C++ ランタイム（x64）と展開先を確認してください。\n{exc}")

if not torch.cuda.is_available():
    sys.exit("CUDA対応のNVIDIA GPUを使用できません。ドライバーを確認してください。")
try:
    # 使用GPUの世代が同梱PyTorchに対応しているか小さな演算で確認する。
    (torch.ones(1, device="cuda") + 1).item()
except RuntimeError:
    sys.exit("GPUでの演算に失敗しました。GPUの世代とドライバーを確認してください。")
free, total = torch.cuda.mem_get_info()
print(f"{torch.cuda.get_device_name(0)}　空きVRAM {free/2**30:.1f} / {total/2**30:.1f} GiB")
if free < 7 * 2**30:
    print("初回生成には空きVRAMが7 GiB必要です。GPUを使うアプリを閉じてください。")
if total < 7 * 2**30:
    sys.exit("現在のGPUは生成に必要なVRAMの容量を満たしていません。")
if not all((engine.ROOT / "studio" / path).is_file() for path, _ in studio.STATIC.values()):
    sys.exit("画面のファイルが不足しています。配布物を再確認してください。")
models = engine.available_models()
print(f"画像モデル {len(models)} 件　LoRA {len(engine.catalog().loras)} 件")
if not models:
    print("モデルが未配置です。SDXL系本体1件（.safetensors）を models\\checkpoints に入れてください。")
if engine.catalog().skipped:
    print(f"認識できなかったファイルが {engine.catalog().skipped} 件あります。形式を確認してください。")
