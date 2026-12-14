"""選んだ機能に必要な補助モデルとライブラリだけを追加する。"""

from pathlib import Path
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parent))
import setup_character
import setup_sdxl_character
import setup_traits
import setup_translation

options = {
    "1": ("日本語から変換（Qwen3 と CPU ライブラリ）", setup_translation.install),
    "2": ("特徴を読み取る（WD タガーと ONNX Runtime）", setup_traits.install),
    "3": ("顔も描き直す・SDXL系（IP-Adapter Plus Face と ViT-H）", setup_sdxl_character.install),
    "4": ("顔も描き直す・Anima（参照用アダプターと推論コード）", setup_character.install),
}


def main():
    print("スタジオを終了し、READMEの各配布元と利用条件を確認してください。")
    print("選んだ項目をPC内に追加します。画像モデル本体・LoRAは取得しません。")
    for number, (label, _) in options.items():
        print(f" {number}　{label}")
    choice = input("番号を入力（複数は 1 3 のように空白区切り、空欄は終了）> ").split()
    if not choice:
        return
    if any(key not in options for key in choice):
        sys.exit("1〜4の番号を使用してください。")
    for key in dict.fromkeys(choice):
        label, install = options[key]
        print(label, flush=True)
        try:
            install()
        except (OSError, ValueError, subprocess.CalledProcessError) as error:
            sys.exit(f"準備できませんでした。通信と空き容量、既存ファイルを確認してください。\n{error}")
    print("選んだ追加機能の準備が完了しました。")


if __name__ == "__main__":
    main()
