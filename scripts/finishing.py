"""保存を指定した画像を完成品フォルダに別名で書き出す。元のPNGは変更しない。"""

import base64
from datetime import datetime
from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import re
import struct
import time
from tempfile import TemporaryDirectory
import uuid

from PIL import Image

from inpaint import pixels
import works


def render(raw, scale):
    size = struct.unpack_from(">II", raw, 16) if len(raw) >= 24 else None
    if size not in ((1024,1024), (1216,832), (832,1216)):
        raise ValueError("制作時の画像サイズを確認してください。")
    # PNGの付加情報は破棄し、元の大きさでは全画素のRGBを維持する。
    with Image.fromarray(pixels(raw, size)) as source, BytesIO() as buffer:
        if scale == 1:
            source.save(buffer, format="PNG")
        else:
            size = tuple(axis * 2 for axis in size)
            with source.resize(size, Image.Resampling.LANCZOS) as large:
                large.save(buffer, format="PNG")
        return buffer.getvalue(), size


def export(sessions, output, key, data):
    save = "ticket" in data
    fields = {"mode","url","scale","accepted"} | ({"ticket"} if save else set())
    url, scale, mode = data.get("url"), data.get("scale"), data.get("mode")
    if (data.keys() != fields or data.get("accepted") is not True or mode not in ("general","adult")
            or not isinstance(url, str) or not re.fullmatch(r"/image/[a-f0-9]{32}", url)
            or type(scale) is not int or scale not in (1, 2)
            or save and not isinstance(data["ticket"], str)):
        raise ValueError("保存する画像とサイズを確認してください。")
    with sessions.lock:
        session = sessions.sessions.get(key)
        if (not session or session.mode != mode or url not in session.images
                or session.expires <= time.monotonic()):
            if mode == "general":
                raise works.StaleImage("画像の参照が切れました。作品一覧で画像を開き直してください。")
            raise ValueError("このタブで生成した画像を選んでください。")
        sessions._check_active(key, session)
        path, checksum = session.images[url]
        if save and session.pending_export != (data["ticket"], url, scale):
            raise ValueError("保存する画像とサイズをもう一度確認してください。")
        # 連打や後発のプレビューで、古い絵や異なる倍率が確定されることを防ぐ。
        request = session.pending_export = object()

    def check():
        sessions._check_active(key, session)
        if session.pending_export is not request or url not in session.images:
            raise ValueError("保存する画像を選び直してください。")

    raw = works.image_bytes(output, mode, path)
    if sha256(raw).digest() != checksum:
        raise ValueError("画像の内容が変更されています。作品を開き直してください。")
    encoded, (width, height) = render(raw, scale)
    result = dict(mode=mode, scale=scale, width=width, height=height)
    if not save:
        ticket = uuid.uuid4().hex
        with sessions.lock:
            check()
            session.pending_export = ticket, url, scale
        if scale == 2:
            result["preview"] = base64.b64encode(encoded).decode("ascii")
        return dict(result, ticket=ticket)

    base = output / "finished" / mode
    for folder in (output / "finished", base):
        folder.mkdir(exist_ok=True)
        works._check(folder, directory=True)
    target = base / f"final_{datetime.now():%Y%m%d_%H%M%S}_{scale}x_{uuid.uuid4().hex}.png"
    with TemporaryDirectory(dir=base, prefix=".writing-") as temp:
        part = Path(temp) / "image.png"
        part.write_bytes(encoded)
        with sessions.lock:
            check()
            # 確定済みファイルへの上書きは禁止。書き込み完了後に新しい名前を付ける。
            if os.name == "nt":
                part.rename(target)
            else:
                target.hardlink_to(part)
            session.pending_export = None
    return dict(result, saved=target.relative_to(output).as_posix())
