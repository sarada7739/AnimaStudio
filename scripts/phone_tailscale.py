"""PCで外出先モードを選んだときだけ、ローカルのTailscaleに端末を照会する。"""

from dataclasses import dataclass
from hashlib import sha256
from ipaddress import IPv4Address, IPv4Network
import json
from pathlib import Path
import re
import socket
import subprocess
import time

import psutil


CLI = Path(r"C:\Program Files\Tailscale\tailscale.exe")
TAILNET = IPv4Network("100.64.0.0/10")


class NotReady(RuntimeError):
    """外部の応答やアカウント情報を含めずにPCへ案内する。"""


@dataclass(frozen=True)
class Device:
    address: str
    client: str
    key: str
    name: str
    online: bool

    def summary(self):
        return dict(id=self.key, name=self.name, ip=self.client, online=self.online)


def _status():
    if not CLI.is_file():
        raise NotReady("PCにTailscaleをインストールして、ログインしてください。")
    try:
        result = subprocess.run(
            [str(CLI), "status", "--json"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=3, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
        data = json.loads(result.stdout)
    except (OSError, subprocess.TimeoutExpired, ValueError, RecursionError):
        raise NotReady("PCのTailscaleを開き、ログインと接続を確認してください。") from None
    if not isinstance(data, dict) or result.returncode or data.get("BackendState") != "Running":
        raise NotReady("PCのTailscaleを開き、ログインして接続をオンにしてください。")
    return data


def _on_adapter(address):
    # 携帯回線などでも同じ範囲のIPが使われる。数値の範囲だけで待受先を決めない。
    try:
        stats = psutil.net_if_stats()
        matches = [name for name, addrs in psutil.net_if_addrs().items()
                   if any(a.family == socket.AF_INET and a.address == address for a in addrs)]
        return (len(matches) == 1 and matches[0] in stats and stats[matches[0]].isup
                and bool(re.fullmatch(r"Tailscale(?: Tunnel)?(?: \d+)?", matches[0], re.I)))
    except (OSError, psutil.Error):
        return False


def _ip(node):
    addresses = node.get("TailscaleIPs")
    if isinstance(addresses, list):
        for value in addresses:
            if not isinstance(value, str):
                continue
            try:
                if IPv4Address(value) in TAILNET:
                    return value
            except ValueError:
                continue
    return None


def devices():
    data = _status()
    pc, peers = data.get("Self"), data.get("Peer") or {}
    if not isinstance(pc, dict) or not isinstance(peers, dict):
        raise NotReady("Tailscaleの端末情報を読み取れません。接続を確認してください。")
    address, user, local_id = _ip(pc), pc.get("UserID"), pc.get("ID")
    if (not address or not _on_adapter(address) or not isinstance(local_id, str) or not local_id
            or type(user) is not int or user <= 0 or pc.get("Tags") or pc.get("Expired")):
        raise NotReady("このPCのTailscale接続を確認できません。個人アカウントで接続し直してください。")
    found = []
    for peer in peers.values():
        if not isinstance(peer, dict):
            continue
        ident, client = peer.get("ID"), _ip(peer)
        if (not isinstance(ident, str) or not ident or ident == local_id or not client or client == address
                or type(peer.get("UserID")) is not int or peer["UserID"] != user
                or peer.get("Tags") or peer.get("AltSharerUserID") or peer.get("Expired")
                or str(peer.get("OS")).casefold() != "ios"):
            continue
        # 表示名は変更されるため、PC・利用者・端末の識別子と両アドレスをまとめて照合する。
        key = sha256(json.dumps([local_id, user, address, ident, client]).encode()).hexdigest()
        name = re.sub(r"[^\w .’'-]", "", str(peer.get("HostName") or ""))[:48].strip() or "iPhone"
        found.append(Device(address, client, key, name, peer.get("Online") is True))
    if not found:
        raise NotReady("同じアカウントのiPhoneが見つかりません。iPhoneでもTailscaleをオンにして、再確認してください。")
    return sorted(found, key=lambda d: (not d.online, d.name, d.client))


def select(key):
    # 画面から任意の接続先やネットワークを指定させない。開始直前に再取得する。
    for device in devices():
        if device.key == key:
            return device
    raise NotReady("端末情報が変わりました。再確認してiPhoneを選び直してください。")


class Guard:
    """同じ画面の並行読込をまとめ、次の操作時に同じ端末・接続先か再確認する。"""

    def __init__(self, device):
        self.device = device
        self.checked_until = 0

    def current(self):
        # verify_request はサーバーの受付スレッドで順に実行される。
        if time.monotonic() >= self.checked_until:
            try:
                select(self.device.key)
            except NotReady:
                return False
            self.checked_until = time.monotonic() + 3
        return True
