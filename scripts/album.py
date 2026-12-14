"""完成品フォルダの直下だけを参照する。端末からパスは受け取らない。"""

from collections import OrderedDict
from datetime import datetime
from io import BytesIO
import os
import secrets
from threading import Lock, BoundedSemaphore

from PIL import Image

import works


LIMIT = 32 * 1024**2
PAGE_SIZE = 12


def stamp(info):
    # Windowsではパスとファイルハンドルでctimeの意味が異なるため共通の項目で比較する。
    return info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_nlink


class Album:
    def __init__(self, output):
        self.output = output
        self.items = OrderedDict()
        self.lock = Lock()
        self.decoders = BoundedSemaphore(2)

    def folder(self, mode):
        if mode not in ("general", "adult"):
            raise ValueError()
        path = self.output
        works._check(path, directory=True)
        for name in ("finished", mode):
            path = path / name
            works._check(path, directory=True)
        return path

    def page(self, mode, page):
        if type(page) is not int or not 1 <= page <= 1000000:
            raise ValueError()
        entries = []
        try:
            folder = self.folder(mode)
        except FileNotFoundError:
            folder = None
        for path in folder.iterdir() if folder else ():
            if path.suffix.lower() != ".png" or path.name.startswith("."):
                continue
            try:
                info = works._check(path, limit=LIMIT)
                date = datetime.fromtimestamp(info.st_mtime).strftime("%Y/%m/%d %H:%M")
                entries.append((info.st_mtime_ns, path.name, stamp(info), date))
            except (OSError, ValueError, OverflowError):
                continue
        entries.sort(reverse=True)
        pages = max(1, (len(entries)+PAGE_SIZE-1)//PAGE_SIZE)
        page = min(page,pages)
        start = (page-1)*PAGE_SIZE
        items = []
        with self.lock:
            for _, name, original, date in entries[start:start+PAGE_SIZE]:
                key = secrets.token_hex(16)
                self.items[key] = mode, name, original
                items.append(dict(id=key, date=date))
            while len(self.items) > 256:
                self.items.popitem(last=False)
        return dict(mode=mode, total=len(entries), page=page, pages=pages, items=items)

    def read(self, mode, key, *, thumb):
        with self.lock:
            entry = self.items.get(key)
        if not entry or mode != entry[0]:
            raise ValueError()
        _, name, original = entry
        with self.decoders:
            path = self.folder(mode) / name
            if stamp(works._check(path,limit=LIMIT)) != original:
                raise ValueError()
            with path.open("rb") as stream:
                if stamp(os.fstat(stream.fileno())) != original:
                    raise ValueError()
                raw = stream.read(LIMIT+1)
                if len(raw) != original[2] or stamp(os.fstat(stream.fileno())) != original:
                    raise ValueError()
            # 原寸と縦横2倍を含む静止PNGだけを扱う。縮小時は付加情報を引き継がない。
            with Image.open(BytesIO(raw),formats=["PNG"]) as image:
                if image.width * image.height > 16_777_216 or image.is_animated:
                    raise ValueError()
                if not thumb:
                    image.verify()
                    return raw, "image/png"
                image.thumbnail((360,360), Image.Resampling.LANCZOS)
                with image.convert("RGB") as preview, BytesIO() as buffer:
                    preview.info.clear()
                    preview.save(buffer, "JPEG", quality=85)
                    return buffer.getvalue(), "image/jpeg"
