"""PC専用のAnima Studioと、明示的に開始したときだけ使えるスマホ接続。"""

from dataclasses import dataclass, field
import hashlib
import json
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from PIL import Image
import re
import sys
from threading import Lock
import time
import traceback
import uuid
import webbrowser

sys.path.insert(0, str(Path(__file__).resolve().parent))
from engine import Engine, HOST, ROOT, OUTPUT, available_models, model_thumbnail, public_catalog
from hand_guides import GUIDES
from runtime_errors import BeforeQueue, GenerationProblem, MissingModel, io_problem
from inpaint import DATA_PREFIX, SOURCE_LIMIT, decode_png
import conditions
import restore
import works
import finishing
import phone
from phone_tailscale import NotReady as TailscaleNotReady
import translation
import traits


PORT = 8191
ORIGIN = f"http://{HOST}:{PORT}"
STATIC = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/guide.html": ("guide.html", "text/html; charset=utf-8"),
    "/guide/style.css": ("guide/style.css", "text/css; charset=utf-8"),
    "/guide/reader.js": ("guide/reader.js", "text/javascript; charset=utf-8"),
    **{f"/guide/{name}.jpg": (f"guide/{name}.jpg", "image/jpeg")
       for name in ("start", "accept", "finish", "export", "draft", "batch", "paint", "save", "load", "words",
                    "before", "after")},
    "/studio.css": ("studio.css", "text/css; charset=utf-8"),
    "/studio.js": ("studio.js", "text/javascript; charset=utf-8"),
    "/model-picker.js": ("model-picker.js", "text/javascript; charset=utf-8"),
    "/model-picker.css": ("model-picker.css", "text/css; charset=utf-8"),
    "/phone-control.js": ("phone-control.js", "text/javascript; charset=utf-8"),
    "/phone-control.css": ("phone-control.css", "text/css; charset=utf-8"),
    "/phone-guide.html": ("../iPhone接続の手順.html", "text/html; charset=utf-8"),
    "/studio/guide/phone.css": ("guide/phone.css", "text/css; charset=utf-8"),
    **{f"/studio/guide/phone-{name}.jpg": (f"guide/phone-{name}.jpg", "image/jpeg") for name in ("editor","album")},
    "/qr.js": ("vendor/qr.js", "text/javascript; charset=utf-8"),
    "/mobile.js": ("mobile.js", "text/javascript; charset=utf-8"),
    "/mobile.css": ("mobile.css", "text/css; charset=utf-8"),
    "/finish.js": ("finish.js", "text/javascript; charset=utf-8"),
    "/assist.js": ("assist.js", "text/javascript; charset=utf-8"),
    "/vendor/animeface.js": ("vendor/animeface.js", "text/javascript; charset=utf-8"),
    "/detect.js": ("detect.js", "text/javascript; charset=utf-8"),
    "/reference.js": ("reference.js", "text/javascript; charset=utf-8"),
    "/reference.css": ("reference.css", "text/css; charset=utf-8"),
    "/favorites.js": ("favorites.js", "text/javascript; charset=utf-8"),
    "/favorites.css": ("favorites.css", "text/css; charset=utf-8"),
    "/extras.css": ("extras.css", "text/css; charset=utf-8"),
    "/gpu-wait.js": ("gpu-wait.js", "text/javascript; charset=utf-8"),
    "/gpu-wait.css": ("gpu-wait.css", "text/css; charset=utf-8"),
    "/conditions.js": ("conditions.js", "text/javascript; charset=utf-8"),
    "/conditions.css": ("conditions.css", "text/css; charset=utf-8"),
    "/restore.js": ("restore.js", "text/javascript; charset=utf-8"),
    "/restore.css": ("restore.css", "text/css; charset=utf-8"),
    "/image-session.js": ("image-session.js", "text/javascript; charset=utf-8"),
    "/work.css": ("work.css", "text/css; charset=utf-8"),
    "/work-meter.js": ("work-meter.js", "text/javascript; charset=utf-8"),
    "/work-panel.js": ("work-panel.js", "text/javascript; charset=utf-8"),
    "/library.js": ("library.js", "text/javascript; charset=utf-8"),
    "/works-panel.js": ("works-panel.js", "text/javascript; charset=utf-8"),
    "/works.css": ("works.css", "text/css; charset=utf-8"),
    "/batch.js": ("batch.js", "text/javascript; charset=utf-8"),
    "/batch.css": ("batch.css", "text/css; charset=utf-8"),
    "/review.js": ("review.js", "text/javascript; charset=utf-8"),
    "/review.css": ("review.css", "text/css; charset=utf-8"),
    "/compare.js": ("compare.js", "text/javascript; charset=utf-8"),
    "/compare.css": ("compare.css", "text/css; charset=utf-8"),
    "/adult-panel.js": ("adult-panel.js", "text/javascript; charset=utf-8"),
    "/adult.css": ("adult.css", "text/css; charset=utf-8"),
    "/inpaint.js": ("inpaint.js", "text/javascript; charset=utf-8"),
    "/mask-tools.js": ("mask-tools.js", "text/javascript; charset=utf-8"),
    "/inpaint.css": ("inpaint.css", "text/css; charset=utf-8"),
    "/sample.png": ("sample.png", "image/png"),
    "/sample-int8.png": ("sample-int8.png", "image/png"),
    "/sample-aesthetic.png": ("sample-aesthetic.png", "image/png"),
    "/sample-four.png": ("sample-four.png", "image/png"),
}


@dataclass
class ImageSession:
    mode: str | None
    expires: float
    images: dict = field(default_factory=dict)
    recipes: dict = field(default_factory=dict)
    pending_restore: tuple | None = None
    pending_export: object = None


class ImageSessions:
    """タブで区分を開いてから離れるまでの参照だけをメモリに保持する。"""

    lifetime = 12 * 3600

    def __init__(self):
        self.lock = Lock()
        self.sessions = {}
        self.works = works.GeneralWorks(OUTPUT, fixtures=OUTPUT != ROOT / "output")

    def expire(self):
        # 強制終了や通信断で終了通知が来なかった参照も残し続けない。
        now = time.monotonic()
        with self.lock:
            for key in [k for k, s in self.sessions.items() if s.expires <= now]:
                del self.sessions[key]

    def begin(self, key, mode):
        if mode not in ("general", "adult"):
            raise ValueError("画像の区分を確認してください。")
        with self.lock:
            now = time.monotonic()
            session = self.sessions.get(key)
            if not session or session.expires <= now:
                session = self.sessions[key] = ImageSession(mode, now + self.lifetime)
            if session.mode != mode:
                raise ValueError("区分が切り替わりました。画面を開き直してください。")
            session.expires = now + self.lifetime
            return session

    def _check_active(self, key, session):
        # 検索中や生成中にも終了通知を受け付ける。古い要求には画像も参照も返さない。
        if self.sessions.get(key) is not session or session.expires <= time.monotonic():
            raise ValueError("この区分の画面は閉じられました。保存先を確認してください。")

    def publish(self, key, session, path, checksum, recipe=None, *, reopen=False):
        with self.lock:
            self._check_active(key, session)
            if reopen:
                # このタブで同じ保存先・同じ内容の版を開き直した場合だけ条件を引き継ぐ。
                recipe = next((session.recipes[u] for u in session.recipes
                               if session.images[u] == (path, checksum)), None)
            url = "/image/" + uuid.uuid4().hex
            session.images[url] = path, checksum
            if recipe is not None:
                session.recipes[url] = recipe
            if len(session.images) > 100:
                oldest = next(iter(session.images))
                session.images.pop(oldest)
                session.recipes.pop(oldest, None)
            return url

    def save_conditions(self, key, data):
        conditions.check_request(data)
        url = data["url"]
        with self.lock:
            session = self.sessions.get(key)
            if not session or session.mode != data["mode"] or url not in session.recipes:
                raise ValueError("このタブに生成時の条件が残っていません。")
            self._check_active(key, session)
            recipe, entry = session.recipes[url], session.images[url]

        def publish(staging, target):
            # モデル照合中も区分の終了通知を受け付け、失効後に保存を確定しない。
            with self.lock:
                self._check_active(key, session)
                if session.recipes.get(url) is not recipe:
                    raise ValueError("画像の参照が失効しました。")
                staging.rename(target)
                session.expires = time.monotonic() + self.lifetime

        return conditions.save(OUTPUT, recipe, entry, data, publish)

    def restore_conditions(self, key, data):
        lookup = restore.query(data)
        apply = lookup is None
        session = self.begin(key, data["mode"])
        with self.lock:
            self._check_active(key, session)
            if apply:
                ticket = session.pending_restore
                if not ticket or ticket[0] != data["ticket"]:
                    raise ValueError("同じタブで制作条件をもう一度照合してください。")
                lookup = ticket[1]
            # 一度の照合につき復元は1回。本文や画像をタブの照合情報には残さない。
            request = session.pending_restore = (None, lookup)
        result = restore.inspect(OUTPUT, session.mode, lookup, apply=apply)
        with self.lock:
            self._check_active(key, session)
            if session.pending_restore is not request:
                raise ValueError("別の条件が選ばれました。もう一度照合してください。")
            session.pending_restore = None
            # 照合時には問題のなかった出力PNGが消えた場合も、警告を確認してから復元する。
            if apply and tuple(result["warnings"]) != ticket[2]:
                raise ValueError("当時の出力PNGの状態が変わりました。もう一度照合して警告を確認してください。")
            if not apply and not result["issues"]:
                result["ticket"] = uuid.uuid4().hex
                session.pending_restore = (result["ticket"], lookup, tuple(result["warnings"]))
        return result

    def load_work(self, key, data, *, thumbnail):
        session = self.begin(key, "general")
        image_id = data["image_id"]
        result = self.works.load(image_id, data.get("work_ref"), thumbnail=thumbnail)
        if thumbnail:
            # サムネイルでは表示・修正用の直近100件を押し出さない。
            with self.lock:
                self._check_active(key, session)
            return result
        path, (width, height) = result
        url = self.publish(key, session, path, bytes.fromhex(image_id), reopen=True)
        return dict(mode="general", image_id=image_id, work_ref=self.works.reference(path),
                    url=url, filename=path.name, width=width, height=height)

    def read(self, key, url):
        with self.lock:
            session = self.sessions.get(key)
            now = time.monotonic()
            if not session or session.expires <= now or url not in session.images:
                raise ValueError("画像を開き直してください。")
            entry = session.images[url]
            session.expires = now + self.lifetime
        raw = stored_image(entry, session.mode)
        # 読み出し中のタブ終了・区分変更・100件の上限で失効した画像を返さない。
        with self.lock:
            self._check_active(key, session)
            if session.images.get(url) != entry:
                raise ValueError("画像を開き直してください。")
        return raw

    def revoke(self, key):
        with self.lock:
            # 本文の転送より先に終了通知が届く場合も、遅れた要求を受け付けない。
            self.sessions[key] = ImageSession(None, time.monotonic() + 900)


def image_bytes(path, mode):
    try:
        return works.image_bytes(OUTPUT, mode, path)
    except (OSError, ValueError):
        raise ValueError("同じ区分の元画像を開き直してください。") from None


def stored_image(entry, mode):
    path, checksum = entry
    raw = image_bytes(path, mode)
    if hashlib.sha256(raw).digest() != checksum:
        raise ValueError("表示後に元画像が変更されました。PNGを開き直してください。")
    return raw


def edit_source(data, images):
    # URLをファイルパスに変換しない。セッション中の画像は発行済みの識別子でのみ参照する。
    source = data.get("source") if isinstance(data, dict) else None
    if not isinstance(source, str):
        raise ValueError("修正する画像を選んでください。")
    if source.startswith(DATA_PREFIX):
        return decode_png(source, SOURCE_LIMIT)
    if source in STATIC and source.endswith(".png") and data.get("mode") == "general":
        return (ROOT / "studio" / STATIC[source][0]).read_bytes()
    entry = images.get(source)
    mode = data.get("mode")
    if mode == "general" and not entry and re.fullmatch(r"/image/[0-9a-f]{32}",source):
        raise works.StaleImage("参照が切れました。必要なマスクを保存し、作品一覧で修正元を開き直してください。")
    if mode not in ("general", "adult") or not entry:
        raise ValueError("同じ区分の生成画像を選ぶか、保存したPNGを開き直してください。")
    return stored_image(entry, mode)


class Studio(ThreadingHTTPServer):
    allow_reuse_address = False
    # 初回表示でCSS・スクリプトと2台の状態確認が重なっても接続を取りこぼさない。
    request_queue_size = 32

    def __init__(self, engine):
        self.engine = engine
        self.busy = Lock()
        self.images = ImageSessions()
        self.release_at = None
        self.phone = phone.PhoneAccess(self,MobileHandler,ImageSessions,OUTPUT)
        super().__init__((HOST, PORT), Handler)

    def server_close(self):
        self.phone.close()
        super().server_close()

    def service_actions(self):
        self.phone.expire()
        self.images.expire()
        # 画像専用サーバーだけに解放を依頼し、動画用GPUに余裕を戻す。
        if self.release_at is None or time.monotonic() < self.release_at:
            return
        if self.busy.acquire(blocking=False):
            try:
                if self.release_at is not None and time.monotonic() >= self.release_at:
                    self.engine.unload()
                    self.release_at = None
            except (OSError, RuntimeError):
                self.release_at = time.monotonic() + 30
            finally:
                self.busy.release()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        # 生成画像の一時URLをコンソールやログファイルに残さない。
        pass

    def send(self, code, data, mime="application/json; charset=utf-8"):
        if not isinstance(data, bytes):
            data = json.dumps(data, ensure_ascii=False).encode()
        self.send_response(code)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("Content-Security-Policy", "default-src 'self'; img-src 'self' data: blob:; frame-ancestors 'none'; object-src 'none'; base-uri 'none'")
        try:
            self.end_headers()
            self.wfile.write(data)
        except ConnectionError:
            # ページを閉じた際に、送信途中の応答や一時URLを出力しない。
            pass

    def local(self):
        return (self.headers.get("Host") == f"{HOST}:{PORT}"
                and self.headers.get("Origin", ORIGIN) == ORIGIN)

    def do_GET(self):
        if not self.local():
            return self.send(403, {"error": "このPCで開いた画面から利用してください。"})
        if self.path == "/api/phone/state":
            return self.send(200,{"active":self.server.phone.server is not None})
        if self.path == "/api/gpu":
            if self.server.busy.locked():
                state = BeforeQueue("busy", "ほかの画像を処理しています。")
                return self.send(200, dict(ready=False, **state.report()))
            try:
                self.server.engine.check_ready()
            except GenerationProblem as problem:
                return self.send(200, dict(ready=False, **problem.report()))
            return self.send(200, {"ready": True})
        if self.path == "/api/status":
            busy = self.server.busy.locked()
            alive = self.server.engine.alive()
            message = "ほかの生成が完了するまでお待ちください。" if busy else ""
            if not alive:
                message = "画像エンジンが停止しています。スタジオを再起動してください。"
            models = available_models()
            return self.send(200, dict(ready=alive and not busy, busy=busy, message=message,
                                       sdxl_character=getattr(self.server.engine, "sdxl_character", False),
                                       models=models, catalog=public_catalog(models), hand_guides=GUIDES))
        match = re.fullmatch(r"/api/model-thumbnail/([a-z0-9]{1,32})", self.path)
        if match:
            try:
                raw = model_thumbnail(match.group(1))
            except (ValueError, OSError, SyntaxError, Image.DecompressionBombError):
                return self.send(404, {"error":"モデルの見本画像を読み込めません。"})
            return self.send(200, raw, "image/jpeg")
        if self.path not in STATIC:
            try:
                raw = self.server.images.read(self.headers.get("X-Studio-Session"), self.path)
            except (OSError, ValueError):
                return self.send(404, {"error": "画像を開き直してください。"})
            return self.send(200, raw, "image/png")
        name, mime = STATIC[self.path]
        path = ROOT / "studio" / name
        if not path or not path.is_file():
            return self.send(404, {"error": "ファイルが見つかりません。"})
        self.send(200, path.read_bytes(), mime)

    def do_POST(self):
        if self.path == "/api/phone":
            if (not self.local() or self.headers.get_all("Origin") != [ORIGIN]
                    or self.headers.get("X-Anima-Control") != "phone"
                    or self.headers.get_content_type() != "application/json"):
                return self.send(403,{"error":"PCのスタジオから操作してください。"})
            try:
                data = phone.read_control(self)
                result = self.server.phone.control(data)
            except ValueError:
                return self.send(400,{"error":"接続先のIPアドレスを選び直してください。"})
            except TailscaleNotReady as error:
                return self.send(503,{"error":str(error)})
            except (OSError,RuntimeError):
                return self.send(503,{"error":"PCのネットワークと8192番ポートの使用状況を確認してください。"})
            return self.send(200,result)
        if self.path not in ("/api/generate", "/api/inpaint", "/api/revoke", "/api/conditions", "/api/restore",
                             "/api/works/open", "/api/works/thumbnail", "/api/finish", "/api/translate", "/api/traits"):
            return self.send(404, {"error": "該当する操作はありません。"})
        if not self.local() or self.headers.get_content_type() != "application/json":
            return self.send(403, {"error": "画像スタジオの画面から送信してください。"})
        key = self.headers.get("X-Studio-Session", "")
        if not re.fullmatch(r"[a-f0-9]{32}", key):
            return self.send(400, {"error": "画像スタジオを再読み込みしてください。"})
        try:
            length = int(self.headers.get("Content-Length", "0"))
            limit = {"/api/generate":12, "/api/inpaint":20, "/api/conditions":20, "/api/traits":12}.get(self.path, 0) * 1024**2 or 32768
            if not 0 < length <= limit:
                raise ValueError()
            self.connection.settimeout(10)
            data = json.loads(self.rfile.read(length).decode("utf-8"))
            if not isinstance(data, dict):
                raise ValueError()
        except (ValueError, RecursionError, TimeoutError):
            return self.send(400, {"error": "送信された設定を読み取れません。"})
        if self.path == "/api/revoke":
            self.server.images.revoke(key)
            return self.send(200, {"revoked": True})
        if self.path in ("/api/translate", "/api/traits"):
            try:
                converted = translation.convert(data) if self.path == "/api/translate" else traits.extract(data)
            except (ValueError, MissingModel) as error:
                return self.send(400, {"error":str(error)})
            except RuntimeError as error:
                return self.send(503, {"error":str(error)})
            return self.send(200, converted)
        if self.path == "/api/finish":
            try:
                result = finishing.export(self.server.images, OUTPUT, key, data)
            except works.StaleImage as error:
                return self.send(400, {"error":str(error), "kind":"stale"})
            except OSError as error:
                problem = io_problem(error)
                if problem.kind == "storage":
                    return self.send(507, problem.report())
                return self.send(500, {"error":"元のPNGと書き出し先の空き容量・書き込み権限を確認してください。"})
            except ValueError as problem:
                return self.send(400, {"error":str(problem) or "画像と保存先を確認してください。"})
            return self.send(200, result)
        if self.path == "/api/restore":
            try:
                restored = self.server.images.restore_conditions(key, data)
            except ValueError as problem:
                return self.send(400, {"error":str(problem)})
            return self.send(200, restored)
        if self.path == "/api/conditions":
            try:
                saved = self.server.images.save_conditions(key, data)
            except (OSError, UnicodeError) as error:
                problem = io_problem(error)
                if problem.kind == "storage":
                    return self.send(507, problem.report())
                return self.send(500, {"error":"原画・生成画像と保存先の空き容量を確認してください。"})
            except ValueError as problem:
                return self.send(400, {"error":str(problem) or "生成画像・原画と保存先を確認してください。"})
            return self.send(200, saved)
        if self.path.startswith("/api/works/"):
            if not works.valid_request(data):
                return self.send(400, {"error": "一般向けの作品の照合値を確認してください。"})
            thumbnail = self.path == "/api/works/thumbnail"
            try:
                result = self.server.images.load_work(key, data, thumbnail=thumbnail)
            except (OSError, ValueError):
                return self.send(404, {"error": "保存した作品を確認できません。元のPNGと区分を確認してください。"})
            if thumbnail:
                return self.send(200, result, "image/png")
            return self.send(200, result)
        if not self.server.busy.acquire(blocking=False):
            return self.send(409, BeforeQueue("busy", "ほかの画像を処理しています。").report())
        waiting = False
        try:
            session = self.server.images.begin(key, data.get("mode"))
            source = original_path = None
            weights = conditions.before_generation(data, self.path == "/api/inpaint")
            if self.path == "/api/inpaint":
                source = edit_source(data, session.images)
                ref = data["source"]
                if ref in STATIC:
                    original_path = ROOT / "studio" / STATIC[ref][0]
                elif not ref.startswith(DATA_PREFIX):
                    original_path = session.images[ref][0]
                result = self.server.engine.generate(data, source=source)
            else:
                result = self.server.engine.generate(data)
            path = Path(result.pop("path"))
            checksum = hashlib.sha256(image_bytes(path, session.mode)).digest()
            recipe = conditions.capture(weights, data, result, source, original_path)
            url = self.server.images.publish(key, session, path, checksum, recipe)
            result["can_save_conditions"] = recipe is not None
            result["mode"] = session.mode
            # 一般向けの同一PNGを重複採用しないための識別子。保存先や一時URLとは独立。
            if session.mode == "general":
                result["image_id"] = checksum.hex()
                result["work_ref"] = self.server.images.works.reference(path)
                if self.path == "/api/inpaint" and data["source"] in STATIC:
                    # 作例の差し替え後、別の絵を元画像として開かないための照合値。
                    result["sample_hash"] = hashlib.sha256(source).hexdigest()
            else:
                result.pop("image_id", None)
                result.pop("work_ref", None)
                result.pop("sample_hash", None)
        except works.StaleImage as error:
            return self.send(400, {"error":str(error), "kind":"stale"})
        except MissingModel as error:
            return self.send(400, GenerationProblem("model", str(error)).report())
        except GenerationProblem as error:
            waiting = isinstance(error, BeforeQueue)
            return self.send(507 if error.kind == "storage" else 503, error.report())
        except OSError as error:
            problem = io_problem(error)
            return self.send(507 if problem.kind == "storage" else 500, problem.report())
        except ValueError as error:
            return self.send(400, {"error": str(error)})
        except RuntimeError as error:
            return self.send(503, {"error": str(error)})
        except Exception as error:
            # 画像・本文・URLを含む例外メッセージを出さず、場所と種類だけを表示する。
            frames = traceback.extract_tb(error.__traceback__)
            places = " → ".join(f"{Path(f.filename).name} {f.lineno}行" for f in frames[-5:])
            print(f"画像処理エラー　{type(error).__name__} / {getattr(error, 'winerror', '')}　{places}",
                  file=sys.stderr, flush=True)
            return self.send(500, {"error": "画像を保存できませんでした。エンジンと保存先を確認してください。"})
        finally:
            if not waiting:
                self.server.release_at = time.monotonic() + 180
            self.server.busy.release()
        self.send(200, dict(url=url, **result))


class MobileHandler(phone.PhoneRoutes,Handler):
    # スマホ側は画面用のスクリプトとスタイルだけを配信し、ローカル操作や見本ファイルは共有しない。
    assets = frozenset(path for path in STATIC if path.endswith((".js",".css"))
                       and not path.startswith(("/phone-control.","/qr.","/guide/","/studio/guide/")))

    def home(self):
        folder = ROOT / "studio"
        html = (folder / "index.html").read_bytes()
        body = b'<body class="mobile locked" data-network="tailscale">' if self.server.guard else b'<body class="mobile locked">'
        return (html.replace(b"/phone-control.",b"/mobile.")
                .replace(b"<body>",body)
                .replace(b"<!-- mobile-view -->",(folder / "mobile.html").read_bytes()))


def main():
    print("Anima Studio を起動中です。初回は少し時間がかかります。", flush=True)
    engine = Engine()
    with Studio(engine) as server, engine:
        print(f"準備できました。{ORIGIN}  を開いてください。\n終了はこの画面で Ctrl+C。", flush=True)
        if "--no-browser" not in sys.argv:
            webbrowser.open(ORIGIN)
        server.serve_forever()


if __name__ == "__main__":
    if not sys.stdout.isatty():
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    try:
        main()
    except KeyboardInterrupt:
        print("画像スタジオを終了しました。")
    except (RuntimeError, OSError) as error:
        if getattr(error, "winerror", None) == 10048:
            sys.exit(f"8191番は使用中です。起動済みの場合は {ORIGIN} を開いてください。")
        sys.exit(f"起動に失敗しました。{error}")
