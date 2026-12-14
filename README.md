# Anima Studio

Anima Studio は、Windows PC の GPU で画像を生成・編集する日本語の Web アプリです。ブラウザーで複数の候補を見比べ、選んだ絵の一部だけを描き直し、後から同じ制作条件を呼び出せます。Anima と SDXL 系のモデルに対応しています。

[ZIPをダウンロード](https://github.com/sarada7739/AnimaStudio/archive/refs/heads/main.zip) ・ [セットアップ](#最初の1枚まで) ・ [モデルの配置](#モデルの配置) ・ [実装の概要](#実装の概要)

| Turbo INT8 | Aesthetic | 4Step |
|:---:|:---:|:---:|
| ![赤いマフラーと雪山の作例](studio/sample-int8.png) | ![夕暮れの山を背景にした作例](studio/sample-aesthetic.png) | ![山の湖を望む作例](studio/sample-four.png) |

### 制作の流れ

1. **候補を比べる**　モデルと LoRA を選び、最大8枚を生成。気になる2枚を同じ倍率・位置で比較できます。
2. **部分的に直す**　ブラシで塗った領域を再生成し、選択範囲外の画素が保たれているかを検査します。
3. **設定を再利用する**　モデル、シード、修正範囲などを保存し、復元時にファイルの照合結果を確認できます。

## 実装の概要

| 処理 | 実装 |
|---|---|
| ブラウザー画面 | [JavaScript](studio/studio.js) と Canvas で候補の比較や修正範囲の指定を行います。 |
| 画像生成 | [Python サーバー](scripts/studio.py) が要求を検証し、[生成エンジン](scripts/engine.py) が選んだモデルに合わせて ComfyUI のワークフローを組み立てます。 |
| 制作条件の復元 | [モデルの照合](scripts/recipe_models.py) と [復元処理](scripts/restore.py) で、保存時の SHA-256 と現在のファイルを比較し、差し替えや不足を検出します。 |
| スマートフォン連携 | [接続管理](scripts/phone.py) で PC 側から一時的に許可した端末に操作画面を提供します。推論は PC 上で実行します。 |

## 最初の1枚まで

1. **取得する**　GitHubの **Code → Download ZIP** で取得し、ZIPを右クリックして「すべて展開」します。Gitを使う場合はリポジトリをクローンします。書き込みできる短い場所（例 `C:\AnimaStudio`）に置き、ZIPの中から直接起動しないでください。
2. **準備する**　`Setup.cmd` をダブルクリックします。公式の展開ツールとPython同梱のComfyUIを取得し、照合・展開・GPU確認を行います。「画像モデル 0 件」は配置前なら正常です。Git、Python、7-Zipの事前インストールは不要です。
3. **モデルを入れる**　まずは手元のSDXL系チェックポイント1個を `models\checkpoints` にコピーします。LoRAは任意です。下の配置例を参照してください。
4. **起動する**　`画像スタジオを起動.cmd` をダブルクリック。黒い画面を残したままモデルを確認し、例文で「画像を生成」を押します。ブラウザーが開かなければ [PC版を開く](http://127.0.0.1:8191/)。終了は黒い画面で **Ctrl+C** です。

次回からは手順4だけです。画像生成はPC内で行います。サンプル画像は操作説明用です。モデルの重み、LoRA、利用者の作品・設定は配布物に含みません。

## 動作環境

- Windows x64、CUDAに対応するNVIDIA GPUとドライバー。目安はWindows 11とGeForce RTX。Mac・AMD・CPUのみの構成は対象外です。
- 初回生成前に**空きVRAMが7 GiB以上**必要です。使用モデルや解像度によってはさらに必要です。
- 初回はインターネット接続と、実行環境用に約10 GBの空きを用意します。モデルと作品の保存分は別です。取得するComfyUIは約2.05 GB。セットアップはユーザーのフォルダに展開し、システムのPythonや受信規則は変更しません。

## モデルの配置

信頼できる配布元から各自で取得し、利用条件を確認してください。モデルを追加した後はスタジオを再起動してください。

```text
AnimaStudio/
  Setup.cmd
  画像スタジオを起動.cmd
  models/
    checkpoints/          SDXL・Illustrious・Ponyの本体
    loras/                LoRA（任意）
    diffusion_models/     Animaの本体
    text_encoders/        Animaのテキストエンコーダー
    vae/                  AnimaのVAE
    model_patches/        Animaの部分修正用パッチ（任意）
```

**SDXL系** はテキストエンコーダー2種とVAEを含む一体型の `.safetensors` が対象です。例は [SDXL Base 1.0](https://huggingface.co/stabilityai/stable-diffusion-xl-base-1.0/blob/main/sd_xl_base_1.0.safetensors) の `sd_xl_base_1.0.safetensors`。SD 1.5、Refiner単体、旧形式のckptには対応しません。IllustriousやPonyは各フォルダ内の `illustrious` や `pony` サブフォルダに整理できます。例として `models\loras\pony\画風.safetensors`。系統を手動で指定するときは同じ場所に `画風.studio.json` を置き、`{"family":"pony"}` のように指定します。

**Anima** は下表の共通2件と、本体のいずれか1件が必要です。ファイル名を変更しないでください。表のパスは `models` からの相対位置です。

| 種別 | ファイル | 配布元 |
|---|---|---|
| 共通 | `text_encoders/qwen_3_06b_base.safetensors` | [Anima](https://huggingface.co/circlestone-labs/Anima/tree/1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101/split_files/text_encoders) |
| 共通 | `vae/qwen_image_vae.safetensors` | [Anima](https://huggingface.co/circlestone-labs/Anima/tree/1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101/split_files/vae) |
| Turbo INT8 | `diffusion_models/anima-turbo-v1.2b-int8convrot.safetensors` | [Bedovyy](https://huggingface.co/Bedovyy/Anima-INT8/tree/fb2abdd59d97b46eb4e8cab83abc009c43cc27e3) |
| Turbo BF16 | `diffusion_models/anima-turbo-v1.2b.safetensors` | [Anima](https://huggingface.co/circlestone-labs/Anima/tree/1bb9a04f43992ebb2ad28bcdb79bf14fc6ddf101/split_files/diffusion_models) |
| Aesthetic | `diffusion_models/anima-aesthetic-v1.1.safetensors` | 同上 |
| 4Step | `diffusion_models/anima_turbo_4step_v5_int8_gptq.safetensors` | [sorryhyun](https://huggingface.co/sorryhyun/anima-turbo-4step/tree/98596547a42978a7a4572d1bdecc2e57c26e05bb/merged) |
| パッチ | `model_patches/anima-lllite-inpainting-v2.safetensors` | [Comfy-Org](https://huggingface.co/Comfy-Org/Anima-LLLite/tree/5b79999eead3359a3b888af05ae868d5abed34a2/model_patches) |

## 追加機能は必要なものだけ

スタジオを終了し、各リンク先の条件を確認してから **Extras.cmd** を開きます。番号を空白で区切って選びます。追加のダウンロードが発生します。空欄で終了します。初回セットアップでは実行しません。

| 番号 | 機能 | 追加するもの |
|---|---|---|
| 1 | 日本語から変換 | [Qwen3 GGUF](https://huggingface.co/unsloth/Qwen3-4B-Instruct-2507-GGUF) と llama-cpp-python ほか |
| 2 | 人物の特徴を読み取る | [WD SwinV2](https://huggingface.co/SmilingWolf/wd-swinv2-tagger-v3) と ONNX Runtime |
| 3 | SDXL系の顔も描き直す | [IP-Adapter Plus FaceとViT-H](https://huggingface.co/h94/IP-Adapter) |
| 4 | Animaの顔も描き直す | [参照アダプター](https://huggingface.co/ElectronGirl/anima-ref-adapter) と [推論コード](https://github.com/ArcAnima/ComfyUI-Anima-Ref-Adapter) |

追加機能なしでも英語での生成、選択式入力、顔を固定する参照方式が使えます。特徴や角度を変えるときは「顔も描き直す」を選びます。SDXL系では顔と髪が枠に入るよう調整します。

## 更新と個人データ

- Gitで取得した場合はスタジオを終了し、フォルダ内で `git pull --ff-only`。ZIPの場合は新版を別の場所に展開し、セットアップ後に `models` と `output` をコピーします。必要な追加機能をもう一度選びます。既存の実行環境を自動更新する仕組みはありません。
- 作品・制作条件は `output` に残ります。参照画像や任意保存の本文を含むことがあります。お気に入りや一般向け作品の印はブラウザーと接続先ごとの保存です。別PCに移す場合は別途保管してください。移行済みの `models/import-manifest.json` がある場合は維持してください。後から独自に追加したモデルのIDは配置先に依存する場合があります。
- 本体はPC内の8190・8191番で動きます。iPhone接続はPCで開始した場合だけ利用します。必要な場合は同梱の「iPhone接続の手順.html」を参照してください。ルーターのポート開放は不要です。

## 準備で困ったとき

| 表示や症状 | 確認すること |
|---|---|
| PowerShellが止まる | 配布元を確認したうえでZIPのプロパティに「許可する」があれば確認し、再展開します。管理されたPCでは管理者に相談してください。 |
| 取得が途中で止まる | 通信と容量を確認し、Setup.cmdを再実行。照合不一致なら指摘されたファイルを退避します。 |
| GPUを認識しない | NVIDIAドライバーの対応、空きVRAM、Visual C++再頒布可能パッケージ（x64）を確認します。 |
| モデルが出ない | 入れ子に展開していないか、拡張子と必要な部品が揃っているか確認し、Setup.cmdを再実行して認識件数を見ます。 |
| 起動できない | スタジオの二重起動と8190・8191番の使用状況を確認。初回は黒い画面を閉じずに待ちます。 |

## 使用している外部ソフトウェア

[ComfyUI Windows Portable v0.48.0](https://github.com/Comfy-Org/ComfyUI/releases/tag/v0.48.0) と [7zr 26.06](https://github.com/ip7z/7zip/releases/tag/26.06) を公式配布元から取得します。版とSHA-256は [セットアップ処理](scripts/setup_runtime.ps1) に記載しています。個別のソフトウェア・モデルにはそれぞれの利用条件が適用されます。

同梱の顔検出データの表示は [animeface.js](studio/vendor/animeface.js) 冒頭、QRコードの表示と許諾文は [qr.js](studio/vendor/qr.js) と [QR-LICENSE.txt](studio/vendor/QR-LICENSE.txt) にあります。
