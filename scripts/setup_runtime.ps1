# Windows PowerShell 5.1 用。管理者権限とグローバルなPythonは不要。
param([string]$Archive = '')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$runtime = Join-Path $root 'ComfyUI_windows_portable'
$cache = Join-Path $root 'downloads'
$version = '0.48.0'
$name = 'ComfyUI_windows_portable_nvidia.7z'
$archiveHash = '66356e4e1bf2271f1198c52c6b4260ed6efbc7b606c951aac53df21ab41d3d08'
$toolHash = 'e80db2dad715a6c5adabe292d31ed54e11f4e9b99ca349827b50573b175891bc'

function Confirm-StudioFile([string]$Path, [string]$Hash) {
    if (!(Test-Path -LiteralPath $Path -PathType Leaf) -or
        (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash -ne $Hash) {
        throw "照合できません。ファイルを別の場所に退避し、もう一度お試しください。 $Path"
    }
}

function Get-StudioRelease([string]$Name, [string]$Url, [string]$Hash) {
    $dest = Join-Path $cache $Name
    if (!(Test-Path -LiteralPath $dest)) {
        $part = "$dest.part"
        Write-Host "取得中　$Name"
        & "$env:SystemRoot\System32\curl.exe" --disable --fail --location --proto '=https' --proto-redir '=https' --retry 3 --connect-timeout 30 --continue-at - --output $part $Url
        if ($LASTEXITCODE -ne 0) {
            throw "取得に失敗しました。接続を確認して再実行してください。再開できない場合は $part を退避してください。"
        }
        Confirm-StudioFile $part $Hash
        [IO.File]::Move($part,$dest)
    } else {
        Confirm-StudioFile $dest $Hash
    }
    return $dest
}

try {
    if (![Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -ne 'AMD64') {
        throw 'Windows x64 用です。64ビットのエクスプローラーから起動してください。'
    }
    if ($root.Length -gt 50 -or $root.StartsWith('\\')) {
        throw '書き込み可能なローカルの短い場所（例 C:\AnimaStudio）に展開してください。'
    }
    foreach ($folder in 'models\checkpoints','models\loras','models\diffusion_models','models\text_encoders','models\vae','models\model_patches','var','output','downloads') {
        [void][IO.Directory]::CreateDirectory((Join-Path $root $folder))
    }
    if (!(Test-Path -LiteralPath $runtime)) {
        Write-Host 'ComfyUI Windows版（Python同梱）と展開用の7zrを準備します。画像モデルやLoRAは取得しません。'
        $tool = Get-StudioRelease '7zr-26.06.exe' 'https://github.com/ip7z/7zip/releases/download/26.06/7zr.exe' $toolHash
        if (!$Archive) {
            $Archive = Get-StudioRelease $name "https://github.com/Comfy-Org/ComfyUI/releases/download/v$version/$name" $archiveHash
        } else {
            Confirm-StudioFile $Archive $archiveHash
        }
        # 途中で停止しても既存の導入先・利用者のファイルを上書きしない。
        $stage = Join-Path $cache ("x-" + [guid]::NewGuid().ToString('N').Substring(0,8))
        [void][IO.Directory]::CreateDirectory($stage)
        Write-Host '照合完了。展開中です。しばらくお待ちください。'
        & $tool x $Archive "-o$stage" -aos -bsp0 -bso0
        if ($LASTEXITCODE -ne 0) { throw "展開に失敗しました。空き容量を確認してください。作業先 $stage" }
        [IO.Directory]::Move((Join-Path $stage 'ComfyUI_windows_portable'), $runtime)
        [IO.Directory]::Delete($stage, $false)
    }
    $python = Join-Path $runtime 'python_embeded\python.exe'
    $info = Join-Path $runtime 'ComfyUI\comfyui_version.py'
    if (!(Test-Path -LiteralPath $python -PathType Leaf) -or !(Test-Path -LiteralPath $info -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $runtime 'ComfyUI\main.py') -PathType Leaf) -or
        !(Select-String -LiteralPath $info -SimpleMatch -Quiet -Pattern "__version__ = `"$version`"")) {
        throw "環境が不完全か、指定版と異なります。既存の $runtime を別の場所に退避して再実行してください。"
    }
    $env:ANIMA_LOCAL_MODELS_ONLY = '1'
    & $python -s -B -X utf8 (Join-Path $PSScriptRoot 'install_check.py')
    if ($LASTEXITCODE -ne 0) { throw '環境の確認に失敗しました。表示に沿って対処し、再実行してください。' }
    Write-Host '環境の準備が完了しました。モデル配置後に「画像スタジオを起動.cmd」を開いてください。'
} catch {
    Write-Host $_.Exception.Message -ForegroundColor Red
    exit 1
}
