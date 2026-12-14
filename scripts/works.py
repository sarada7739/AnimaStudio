"""一般向けで照合値を持つ保存済みPNGを、1件ずつ検証して開く。"""

from datetime import date
from hashlib import sha256
from io import BytesIO
import os
import re
import stat
import struct
from threading import Lock

from PIL import Image

from inpaint import SOURCE_LIMIT, pixels


class StaleImage(ValueError):
    """現在の区分の作品から版を照合し直す必要がある。"""


def valid_request(data):
    fields = data.keys() - {"mode"}
    if data.get("mode") != "general" or fields not in ({"image_id"}, {"image_id", "work_ref"}):
        return False
    return all(isinstance(data[key], str) and re.fullmatch(r"[0-9a-f]{64}", data[key]) for key in fields)


def _check(path, *, directory=False, limit=SOURCE_LIMIT):
    # Windowsのジャンクションなど、リンク先をたどる再解析ポイントも除外する。
    info = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (not expected(info.st_mode) or
            getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT):
        raise ValueError()
    if not directory and (info.st_nlink != 1 or not 0 < info.st_size <= limit):
        raise ValueError()
    return info


def image_bytes(output, mode, path):
    """保存時・再表示時・修正時に同じ区分と通常ファイルの検査を通す。"""
    if mode not in ("general", "adult"):
        raise ValueError()
    parts = path.relative_to(output / mode).parts
    if not parts or ".." in parts:
        raise ValueError()
    folder = output
    _check(folder, directory=True)
    for name in (mode, *parts[:-1]):
        folder = folder / name
        _check(folder, directory=True)
    info = _check(path)
    with path.open("rb") as stream:
        if not os.path.samestat(info, os.fstat(stream.fileno())):
            raise ValueError()
        raw = stream.read(SOURCE_LIMIT + 1)
    if len(raw) != info.st_size:
        raise ValueError()
    return raw


class GeneralWorks:
    def __init__(self, output, *, fixtures=False):
        self.output = output
        self.root = output / "general"
        self.fixtures = fixtures
        self.lock = Lock()
        self.checksums = {}

    def reference(self, path):
        relative = path.relative_to(self.root).as_posix()
        return sha256(relative.encode("utf-8")).hexdigest()

    def _paths(self):
        # 一般向けの日付フォルダ直下に限る。試験サーバーの出力は専用の仮フォルダにある。
        _check(self.output, directory=True)
        _check(self.root, directory=True)
        for folder in self.root.iterdir():
            if self.fixtures and re.fullmatch(r"test-[0-9]+\.png", folder.name):
                yield folder
            elif re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", folder.name):
                try:
                    date.fromisoformat(folder.name)
                    _check(folder, directory=True)
                    for path in folder.iterdir():
                        if re.fullmatch(r"(?:anima|sdxl|repair)_[a-z0-9_]+\.png", path.name):
                            yield path
                except (OSError, ValueError):
                    continue

    def _find(self, image_id, work_ref):
        for path in self._paths():
            if work_ref is not None and self.reference(path) != work_ref:
                continue
            try:
                # 旧版の採用記録には保存先の照合値がない。変更のない不一致ファイルだけ読み飛ばす。
                if work_ref is None:
                    info = _check(path)
                    stamp = (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)
                    cached = self.checksums.get(path)
                    if cached and cached[0] == stamp and cached[1] != image_id:
                        continue
                raw = image_bytes(self.output, "general", path)
                checksum = sha256(raw).hexdigest()
                if work_ref is None:
                    self.checksums[path] = stamp, checksum
                if checksum == image_id:
                    return path, raw
            except (OSError, ValueError):
                pass
            if work_ref is not None:
                break
        raise ValueError()

    def load(self, image_id, work_ref=None, *, thumbnail=False):
        with self.lock:
            path, raw = self._find(image_id, work_ref)
        if len(raw) < 24:
            raise ValueError()
        size = struct.unpack_from(">II", raw, 16)
        if size not in ((1024, 1024), (832, 1216), (1216, 832)):
            raise ValueError()
        rgb = pixels(raw, size)
        if not thumbnail:
            return path, size
        # 元のPNGの付加情報を引き継がず、検証済みの画素だけを縮小する。
        with Image.fromarray(rgb) as image, BytesIO() as buffer:
            image.thumbnail((256, 256), Image.Resampling.LANCZOS)
            image.save(buffer, format="PNG")
            return buffer.getvalue()
