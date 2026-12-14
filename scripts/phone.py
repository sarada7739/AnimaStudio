"""PCで開始したときだけ、自宅LANまたはTailscaleで1台に許可するスマホ画面。"""

import hmac
from http.server import ThreadingHTTPServer
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
import json
import math
import re
import secrets
import socket
from threading import Lock, Thread
import time

from PIL.Image import DecompressionBombError as ImageError

from album import Album
import phone_tailscale


PORT = 8192
PAIR_SECONDS = 300
USE_SECONDS = 8 * 3600
HOME = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def interfaces():
    import psutil

    result = {}
    stats = psutil.net_if_stats()
    for name, addresses in psutil.net_if_addrs().items():
        if name not in stats or not stats[name].isup:
            continue
        for address in addresses:
            if address.family != socket.AF_INET or not address.netmask:
                continue
            try:
                binding = IPv4Interface((address.address, address.netmask))
            except ValueError:
                continue
            if binding.network.prefixlen < 31 and any(binding.network.subnet_of(n) for n in HOME):
                result[str(binding.ip)] = binding.network
    return result


class Pairing:
    def __init__(self):
        self.lock = Lock()
        self.qr = secrets.token_urlsafe(32)
        self.pin = f"{secrets.randbelow(10**8):08d}"
        self.key = None
        self.client = None
        self.attempts = 0
        self.until = time.monotonic() + PAIR_SECONDS

    def status(self):
        with self.lock:
            remaining = math.ceil(self.until - time.monotonic())
            if remaining <= 0:
                return {"state":"off"}
            if self.client:
                return dict(state="connected", remaining=remaining, client=self.client)
            return dict(state="waiting", remaining=remaining, code=self.pin, qr=self.qr)

    def pair(self, client, code):
        with self.lock:
            if self.key or time.monotonic() >= self.until:
                return None
            if (not isinstance(code,str) or not code.isascii() or
                    not (hmac.compare_digest(self.qr,code) or hmac.compare_digest(self.pin,code))):
                self.attempts += 1
                if self.attempts >= 5:
                    self.until = 0
                return None
            self.qr = self.pin = None
            self.client = client
            self.key = secrets.token_urlsafe(32)
            self.until = time.monotonic() + USE_SECONDS
            return self.key

    def valid(self, client, key):
        with self.lock:
            return (time.monotonic() < self.until and client == self.client and self.key is not None
                    and isinstance(key,str) and key.isascii() and hmac.compare_digest(self.key,key))

    def stop(self):
        with self.lock:
            self.until = 0
            self.key = self.qr = self.pin = None


class PhoneServer(ThreadingHTTPServer):
    """生成の排他とGPU解放時刻は共有し、画像参照と接続許可はPCと分離する。"""
    allow_reuse_address = False
    request_queue_size = 32

    def __init__(self, pc, address, network, handler, images, output, port, device=None):
        self.pc = pc
        self.engine, self.busy = pc.engine, pc.busy
        self.images = images
        self.album = Album(output)
        self.access = Pairing()
        self.network = network
        self.guard = phone_tailscale.Guard(device) if device else None
        super().__init__((address,port),handler)
        self.host = f"{address}:{self.server_port}"
        self.origin = "http://" + self.host

    @property
    def release_at(self):
        return self.pc.release_at

    @release_at.setter
    def release_at(self,value):
        self.pc.release_at = value

    def verify_request(self, request, client_address):
        if IPv4Address(client_address[0]) not in self.network:
            return False
        if self.guard and not self.guard.current():
            self.access.stop()
            return False
        return True

    def describe(self, info):
        if self.guard:
            return dict(info, url=self.origin + "/", mode="tailscale", target=self.guard.device.client)
        return dict(info, url=self.origin + "/", mode="home")

    def service_actions(self):
        self.images.expire()

    def handle_error(self, request, client_address):
        # 通信断などの例外に端末情報やリクエスト内容を含めない。
        print("iPhoneとの通信が中断されました。",flush=True)


class PhoneAccess:
    def __init__(self, pc, handler, sessions, output, port=PORT):
        self.lock = Lock()
        self.pc, self.handler, self.sessions = pc, handler, sessions
        self.output, self.port = output, port
        self.server = None

    def _stop(self):
        server = self.server
        if server:
            self.server = None
            server.access.stop()
            with server.images.lock:
                server.images.sessions.clear()
            server.shutdown()
            server.server_close()

    def close(self):
        with self.lock:
            self._stop()

    def expire(self):
        if self.server:
            with self.lock:
                if self.server and self.server.access.status()["state"] == "off":
                    self._stop()

    def control(self, data):
        action = data.get("action")
        mode = data.get("mode","home")
        if action not in ("status","start","stop") or mode not in ("home","tailscale"):
            raise ValueError("接続操作を選び直してください。")
        with self.lock:
            if action == "stop":
                self._stop()
                return {"state":"off"}
            if self.server:
                info = self.server.access.status()
                if info["state"] != "off":
                    return self.server.describe(info)
                self._stop()
            if action == "start" and data.get("trusted") is not True:
                raise ValueError("接続先を確認してください。")
            device = None
            if mode == "tailscale":
                if action == "status":
                    try:
                        devices = phone_tailscale.devices()
                    except phone_tailscale.NotReady as error:
                        return dict(state="off", mode=mode, devices=[], message=str(error))
                    return dict(state="off", mode=mode, devices=[d.summary() for d in devices])
                if "address" in data or not isinstance(data.get("device"),str):
                    raise ValueError("iPhoneを選び直してください。")
                device = phone_tailscale.select(data["device"])
                address, network = device.address, IPv4Network(device.client + "/32")
            else:
                choices = interfaces()
                if action == "status":
                    return dict(state="off", mode=mode, addresses=list(choices))
                address = data.get("address")
                if not isinstance(address,str) or address not in choices or "device" in data:
                    raise ValueError("自宅のネットワークとPCのアドレスを確認してください。")
                network = choices[address]
            server = PhoneServer(self.pc,address,network,self.handler,self.sessions(),self.output,self.port,device)
            Thread(target=server.serve_forever, args=(0.25,), daemon=True).start()
            self.server = server
            return server.describe(server.access.status())


class PhoneRoutes:
    """スマホで必要な経路だけを許可する。PCの接続設定・過去の制作条件は扱わない。"""
    timeout = 15

    def local(self):
        return (self.headers.get_all("Host") == [self.server.host] and
                self.headers.get_all("Origin", [self.server.origin]) == [self.server.origin] and
                (self.command != "POST" or self.headers.get("Origin") == self.server.origin))

    def authenticated(self):
        return self.server.access.valid(self.client_address[0],self.headers.get("X-Anima-Phone"))

    def send(self, code, data, mime="application/json; charset=utf-8"):
        # 接続解除中に生成や縮小が済んでも、終了した端末に結果を返さない。
        if getattr(self,"protected",False) and not self.authenticated():
            return super().send(401, {"error":"接続が終了しました。PCで再接続してください。"})
        return super().send(code,data,mime)

    def do_GET(self):
        if not self.local():
            return self.send(403,{})
        if self.path == "/":
            return self.send(200,self.home(),"text/html; charset=utf-8")
        if self.path in self.assets:
            return super().do_GET()
        self.protected = True
        if not self.authenticated():
            return self.send(401,{})
        if (self.path in ("/api/status","/api/gpu") or re.fullmatch(r"/image/[a-f0-9]{32}",self.path)
                or re.fullmatch(r"/api/model-thumbnail/[a-z0-9]{1,32}",self.path)):
            return super().do_GET()
        if self.path == "/api/connected":
            return self.send(200,{"connected":True})
        match = re.fullmatch(r"/album/(general|adult)/(thumb|full)/([a-f0-9]{32})",self.path)
        if match:
            mode, kind, key = match.groups()
            try:
                raw, mime = self.server.album.read(mode,key,thumb=kind == "thumb")
            except (OSError,ValueError,SyntaxError,ImageError):
                return self.send(404,{"error":"この完成品を読み込めません。一覧を更新してください。"})
            return self.send(200,raw,mime)
        return self.send(404,{})

    def do_POST(self):
        if not self.local() or self.headers.get_content_type() != "application/json":
            return self.send(403,{})
        if self.path != "/api/pair":
            self.protected = True
            if not self.authenticated():
                return self.send(401,{})
        if self.path in ("/api/generate","/api/finish","/api/revoke","/api/translate","/api/traits"):
            return super().do_POST()
        if self.path not in ("/api/pair","/api/album","/api/disconnect"):
            return self.send(404,{})
        try:
            data = read_control(self)
            if self.path == "/api/pair":
                key = self.server.access.pair(self.client_address[0],data.get("code"))
                if not key:
                    return self.send(403,{"error":"コードを確認してください。接続済みか期限切れの場合はPCで開始し直してください。"})
                return self.send(200,{"key":key})
            if self.path == "/api/disconnect":
                self.server.access.stop()
                self.protected = False
                return self.send(200,{"disconnected":True})
            return self.send(200,self.server.album.page(data.get("mode"),data.get("page")))
        except (ValueError,OSError):
            return self.send(400,{"error":"画像の区分と保存先を確認してください。"})


def read_control(handler):
    size = int(handler.headers.get("Content-Length",0))
    if not 0 < size <= 512:
        raise ValueError()
    handler.connection.settimeout(5)
    value = json.loads(handler.rfile.read(size))
    if not isinstance(value,dict):
        raise ValueError()
    return value

