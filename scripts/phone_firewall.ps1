param([switch]$CheckOnly)
# ユーザーが右クリックで明示的に起動した場合に限り、接続中の1台と専用ポートだけを許可する。
$ErrorActionPreference = "Stop"
$name = "AnimaStudio-iPhone-Temporary-8192"
$exe = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot "..\ComfyUI_windows_portable\python_embeded\python.exe"))

function Test-StudioPhoneAddress([string]$LocalIP, [int]$Prefix, [string]$PhoneIP) {
    if ($Prefix -lt 8 -or $Prefix -gt 30 -or $PhoneIP -notmatch '^\d{1,3}(\.\d{1,3}){3}$') { return $false }
    $parsed = $null
    if (![Net.IPAddress]::TryParse($PhoneIP, [ref]$parsed) -or $parsed.ToString() -cne $PhoneIP) { return $false }
    if ($LocalIP -eq $PhoneIP -or $PhoneIP -notmatch '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)') { return $false }
    $left = ([Net.IPAddress]::Parse($LocalIP)).GetAddressBytes()
    $right = $parsed.GetAddressBytes()
    $network = $true
    $broadcast = $true
    for ($i = 0; $i -lt 32; $i++) {
        $index = $i -shr 3
        $bit = 128 -shr ($i % 8)
        if ($i -lt $Prefix) {
            if (($left[$index] -band $bit) -ne ($right[$index] -band $bit)) { return $false }
        } elseif ($right[$index] -band $bit) { $network = $false } else { $broadcast = $false }
    }
    return !$network -and !$broadcast
}

function Test-StudioVpnIP([string]$Address) {
    $ip = $null
    if (![Net.IPAddress]::TryParse($Address, [ref]$ip) -or $ip.ToString() -cne $Address) { return $false }
    $bytes = $ip.GetAddressBytes()
    return ($bytes.Length -eq 4 -and $bytes[0] -eq 100 -and $bytes[1] -ge 64 -and $bytes[1] -le 127)
}

function Test-StudioVpnPhone([string]$LocalIP, [string]$PhoneIP, $Status) {
    if (!(Test-StudioVpnIP $LocalIP) -or !(Test-StudioVpnIP $PhoneIP) -or $LocalIP -eq $PhoneIP) { return $false }
    if ($Status.BackendState -ne "Running" -or !$Status.Self.UserID -or $Status.Self.Tags -or
            $Status.Self.TailscaleIPs -notcontains $LocalIP) { return $false }
    $matchesPhone = @($Status.Peer.PSObject.Properties.Value | Where-Object {
        $_.UserID -eq $Status.Self.UserID -and $_.OS -eq "iOS" -and !$_.Tags -and !$_.Expired -and
        !$_.AltSharerUserID -and $_.TailscaleIPs -contains $PhoneIP
    })
    return ($matchesPhone.Count -eq 1)
}

if ($CheckOnly) {
    if (!(Test-StudioPhoneAddress "192.168.3.3" 24 "192.168.3.44")) { throw "同じネットワークの判定に失敗しました。" }
    foreach ($ip in @("192.168.3.3","192.168.3.0","192.168.3.255","192.168.4.4","192.168.3.02","0.0.0.0","::1","Any","")) {
        if (Test-StudioPhoneAddress "192.168.3.3" 24 $ip) { throw "対象アドレスの制限に失敗しました。" }
    }
    $sample = [pscustomobject]@{BackendState="Running"; Self=@{UserID=7; TailscaleIPs=@("100.64.1.1")};
        Peer=[pscustomobject]@{one=@{UserID=7; OS="iOS"; TailscaleIPs=@("100.127.0.4")};
                              two=@{UserID=8; OS="iOS"; TailscaleIPs=@("100.98.0.3")}}}
    if (!(Test-StudioVpnPhone "100.64.1.1" "100.127.0.4" $sample)) { throw "iPhoneの確認に失敗しました。" }
    foreach ($ip in @("100.64.1.1","100.127.0.5","100.98.0.3","100.128.0.4","100.63.1.1","::1","Any","")) {
        if (Test-StudioVpnPhone "100.64.1.1" $ip $sample) { throw "VPNの対象制限に失敗しました。" }
    }
    Write-Output "自宅とTailscaleのアドレス検証に合格しました。Windowsの設定は変更していません。"
    exit 0
}

$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (!(New-Object Security.Principal.WindowsPrincipal($identity)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw "この補助ツールは「iPhone通信を一時許可.cmd」を右クリックし「管理者として実行」から使います。"
}
$old = Get-NetFirewallRule -Name $name -ErrorAction SilentlyContinue
if ($old) {
    if ($old.DisplayName -ne $name) { throw "同名の別の規則があるため操作しません。" }
    if ((Read-Host "前の一時許可を解除して終了する場合は Y を入力") -eq "Y") {
        Remove-NetFirewallRule -Name $name
        Write-Output "一時許可を解除しました。"
    }
    exit 0
}
$listener = @(Get-NetTCPConnection -State Listen -LocalPort 8192 -ErrorAction SilentlyContinue |
    Where-Object { (Get-Process -Id $_.OwningProcess).Path -eq $exe })
if ($listener.Count -ne 1) { throw "先にPCのスタジオで「iPhone接続」を開始して、QRコードを表示してください。" }
$address = $listener[0].LocalAddress
$processId = $listener[0].OwningProcess
$adapter = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $address
$networkProfile = (Get-NetConnectionProfile -InterfaceIndex $adapter.InterfaceIndex).NetworkCategory.ToString()
if ($networkProfile -notin @("Private","Public")) { throw "個人用のネットワークで実行してください。" }
$options = @{}
if (Test-StudioVpnIP $address) {
    $cli = "C:\Program Files\Tailscale\tailscale.exe"
    if ($adapter.InterfaceAlias -notmatch '^Tailscale( Tunnel)?( \d+)?$' -or !(Test-Path -LiteralPath $cli)) {
        throw "Tailscaleの接続を確認してください。"
    }
    $remote = (Read-Host "PCの「iPhone接続」で許可したiPhoneのTailscale IPv4").Trim()
    $state = & $cli status --json 2>$null | ConvertFrom-Json
    if ($LASTEXITCODE -ne 0 -or !(Test-StudioVpnPhone $address $remote $state)) {
        throw "Tailscaleで同じアカウントのiPhoneを確認できませんでした。"
    }
    $options.InterfaceAlias = $adapter.InterfaceAlias
} else {
    Write-Output "自宅のWi-Fiだけで使ってください。iPhoneの「設定」→「Wi-Fi」→接続先のⓘでIPアドレスを確認します。"
    $remote = (Read-Host "iPhoneのIPv4アドレス").Trim()
    if (!(Test-StudioPhoneAddress $address $adapter.PrefixLength $remote)) { throw "同じネットワークのiPhoneのIPv4を入力してください。" }
}
Write-Output "受信元 $remote → このPC $address のTCP 8192、ネットワーク区分 $networkProfile、対象 $exe"
if ((Read-Host "この接続中だけ許可する場合は Y を入力") -ne "Y") { exit 0 }
function Test-StudioListening {
    return [bool](Get-NetTCPConnection -State Listen -LocalPort 8192 -LocalAddress $address -OwningProcess $processId -ErrorAction SilentlyContinue)
}
if (!(Test-StudioListening)) { throw "接続待ちが終わりました。PCで接続を開始し直してください。" }
$rule = New-NetFirewallRule -Name $name -DisplayName $name -Action Allow -Direction Inbound -Protocol TCP -LocalPort 8192 -LocalAddress $address -RemoteAddress $remote -Program $exe -Profile $networkProfile -EdgeTraversalPolicy Block @options
try {
    Write-Output "許可しました。この画面は閉じずにQRコードを読み取ってください。スタジオの「iPhone接続を終了」で許可を解除します。"
    $until = (Get-Date).AddMinutes(485)
    while ((Get-Date) -lt $until -and (Test-StudioListening)) { Start-Sleep -Seconds 3 }
} finally {
    Remove-NetFirewallRule -InputObject $rule
    Write-Output "一時許可を解除しました。"
}
