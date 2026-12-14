"use strict";

// 確認前はファイルに触れず、今の区分と開いた後の動作だけを案内する。
function confirmStudioPng(mode, restore = false, mask = false) {
  const dialog = document.getElementById("png-dialog");
  if (dialog.open || !["general", "adult"].includes(mode)) return Promise.resolve(false);
  const label = mode === "adult" ? "成人向け" : "一般向け";
  const title = document.getElementById("png-title");
  const action = document.getElementById("png-action");
  const confirm = document.getElementById("png-confirm");
  title.textContent = label + "でPNGを開きますか？";
  action.textContent = restore ? "作品の原画と照合し、一致した場合だけプレビューに表示します。" : "部分修正の画面に画像を表示します。";
  confirm.textContent = label + "で開く";
  if (mask) {
    title.textContent = label + "でマスクを開きますか？";
    action.textContent = "選んだ白黒PNGの範囲を、今の原画に重ねて表示します。確定前に取り消せます。";
    confirm.textContent = label + "でマスクを表示";
  }
  const form = dialog.querySelector("form");
  return new Promise(resolve => {
    // closeイベントは遅れて届くため、次のファイル選択より先にここで完了する。
    form.onsubmit = dialog.oncancel = event => {
      event.preventDefault();
      const accepted = event.submitter === confirm;
      form.onsubmit = dialog.oncancel = null;
      dialog.close();
      title.textContent = action.textContent = confirm.textContent = "";
      resolve(accepted);
    };
    dialog.showModal();
  });
}

function cancelStudioPng() {
  if (document.getElementById("png-dialog").open) document.getElementById("png-cancel").click();
}

async function studioPngHash(bytes) {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2,"0")).join("");
}

// デコード前に寸法と形式を調べ、大きな画像やアニメーションを読み込まない。
async function studioPngHeader(file, mask = false) {
  if (file.size > 8 * 1024 * 1024) throw new Error("8 MiB以下のPNGを選んでください。");
  const bytes = new DataView(await file.arrayBuffer());
  const invalid = "静止画のPNGを選んでください。";
  if (bytes.byteLength < 33 || bytes.getUint32(0) !== 0x89504e47 || bytes.getUint32(4) !== 0x0d0a1a0a
      || bytes.getUint32(8) !== 13 || bytes.getUint32(12) !== 0x49484452) throw new Error(invalid);
  const width = bytes.getUint32(16);
  const height = bytes.getUint32(20);
  if (!["1024x1024", "1216x832", "832x1216"].includes(width + "x" + height)) {
    throw new Error("1024×1024、832×1216、1216×832のPNGだけを開けます。");
  }
  if (bytes.getUint8(24) !== 8 || !(mask ? [0, 2, 4, 6] : [2, 6]).includes(bytes.getUint8(25))) {
    if (mask) throw new Error("8ビットの白黒PNGを選んでください。");
    throw new Error("8ビットのRGBまたはRGBAのPNGを選んでください。");
  }
  for (let offset = 8; offset + 12 <= bytes.byteLength;) {
    const length = bytes.getUint32(offset);
    const kind = String.fromCharCode(...new Uint8Array(bytes.buffer, offset + 4, 4));
    if (kind === "acTL") throw new Error(invalid);
    if (kind === "eXIf") throw new Error("向きのずれを防ぐため、EXIFのないPNGを選んでください。");
    if (kind === "tRNS") throw new Error("透過のないPNGを選んでください。");
    if (kind === "IEND") break;
    offset += length + 12;
    if (offset > bytes.byteLength) throw new Error(invalid);
  }
  return bytes;
}

async function readStudioPng(file, session) {
  const bytes = await studioPngHeader(file);
  const width = bytes.getUint32(16), height = bytes.getUint32(20);
  const blob = new Blob([bytes.buffer], {type: "image/png"});
  // 修正時の送信データは画面の画像やダウンロードリンクに設定しない。
  const url = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(new Error("PNGを読み込めませんでした。"));
    reader.readAsDataURL(blob);
  });
  const image = await session.decode(blob);
  if (width !== image.naturalWidth || height !== image.naturalHeight) {
    session.discard(image);
    throw new Error("PNGの画像サイズを確認してください。");
  }
  if (bytes.getUint8(25) === 6) {
    const probe = document.createElement("canvas");
    probe.width = width;
    probe.height = height;
    const ctx = probe.getContext("2d");
    ctx.drawImage(image, 0, 0);
    const pixels = ctx.getImageData(0, 0, width, height).data;
    for (let i = 3; i < pixels.length; i += 4) {
      if (pixels[i] !== 255) {
        session.discard(image);
        throw new Error("透過のないPNGを選んでください。");
      }
    }
  }
  const data = { original:true, imported:true, mode:session.mode, filename:file.name, file, url, width, height, image };
  if (session.mode === "general") {
    data.fileHash = await studioPngHash(bytes.buffer);
  }
  return data;
}

function studioMaskPixels(image, width, height) {
  if ((image.naturalWidth ?? image.width) !== width || (image.naturalHeight ?? image.height) !== height) {
    throw new Error("原画と同じ寸法のマスクを選んでください。");
  }
  const temp = document.createElement("canvas");
  temp.width = width;
  temp.height = height;
  const context = temp.getContext("2d");
  context.drawImage(image, 0, 0);
  return MaskTools.read(context.getImageData(0, 0, width, height).data, true);
}

function createInpaintEditor(onApply, onChoose) {
  const id = key => document.getElementById(key);
  const dialog = id("inpaint-dialog");
  const form = id("inpaint-form");
  const stage = id("mask-stage");
  const layers = id("mask-layers");
  const base = id("paint-source");
  const mask = id("mask");
  const ctx = mask.getContext("2d", { alpha: false, willReadFrequently: true });
  const guardLayer = id("mask-guard");
  const guardCtx = guardLayer.getContext("2d", {willReadFrequently: true});
  const delta = id("flood-delta");
  const radius = id("mask-radius");
  const maskFile = id("mask-file");
  const cursor = id("brush-cursor");
  const size = id("brush-size");
  const prompt = id("inpaint-prompt");
  const strength = id("denoise");
  const seed = id("inpaint-seed");
  const submit = id("inpaint-submit");
  const compare = id("compare-strengths");
  const options = id("strength-options");
  const tiles = id("strength-tiles");
  const use = id("strength-use");
  const undo = id("undo-mask");
  const clear = id("clear-mask");
  let source = null;
  let originalImage = null;
  let comparison = null;
  let tool = "brush";
  let drag = null;
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let selected = 0;
  let history = [];
  let guard = null;
  let draft = null;
  let fileRequest = 0;
  let pending = false;

  function error(text = "") {
    id("inpaint-error").textContent = text;
    id("inpaint-error").hidden = !text;
    if (text) id("inpaint-error").scrollIntoView({block: "nearest"});
  }

  // 二枚のキャンバスは実寸のまま同じ枠に入れ、表示だけを拡大・移動する。
  function layout() {
    if (!dialog.open) return;
    const w = stage.clientWidth;
    const h = stage.clientHeight;
    const scale = Math.min((w - 20) / mask.width, (h - 20) / mask.height, 1) * zoom;
    const width = mask.width * scale;
    const height = mask.height * scale;
    const limit = (value, range) => Math.sign(value) * Math.min(Math.abs(value), Math.max(0, range));
    panX = limit(panX, (width - w) / 2 + 10);
    panY = limit(panY, (height - h) / 2 + 10);
    layers.style.width = width + "px";
    layers.style.height = height + "px";
    layers.style.left = ((w - width) / 2 + panX) + "px";
    layers.style.top = ((h - height) / 2 + panY) + "px";
    id("fit-mask").textContent = Math.round(zoom * 100) + "%";
    id("zoom-out").disabled = pending || zoom === 1;
    id("zoom-in").disabled = pending || zoom === 12;
    cursor.hidden = true;
  }

  function magnify(factor, x = 0, y = 0) {
    if (drag || pending) return;
    const next = Math.max(1, Math.min(12, zoom * factor));
    panX = x + (panX - x) * next / zoom;
    panY = y + (panY - y) * next / zoom;
    zoom = next;
    layout();
  }
  function fit() {
    zoom = 1;
    panX = panY = 0;
    layout();
  }
  id("zoom-in").onclick = () => magnify(1.5);
  id("zoom-out").onclick = () => magnify(1 / 1.5);
  id("fit-mask").onclick = fit;
  new ResizeObserver(layout).observe(stage);
  stage.addEventListener("wheel", event => {
    event.preventDefault();
    const rect = stage.getBoundingClientRect();
    magnify(event.deltaY < 0 ? 1.18 : 1 / 1.18,
      event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
  }, {passive: false});

  const hints = {
    brush: "赤が修正範囲、水色が保護範囲です。拡大後は「移動」で表示位置を変えられます。",
    eraser: "赤い範囲を消します。水色の保護は残ります。",
    flood: "人物や小物の内側を押すと、色の近い部分を輪郭に沿って追加します。はみ出すときは許容差を下げてください。",
    protect: "残したい部分を水色で塗ります。ブラシや輪郭、境界調整でも描き直されません。",
    pan: "画像を拡大し、ドラッグで表示位置を変えます。"
  };
  function setTool(name) {
    tool = name;
    for (const key of Object.keys(hints)) id(key).setAttribute("aria-pressed", String(name === key));
    stage.toggleAttribute("data-pan", name === "pan" || draft !== null);
    stage.toggleAttribute("data-flood", name === "flood" && !draft);
    id("mask-hint").textContent = draft ? "赤い範囲を確認してから、画像上部で確定してください。" : hints[name];
    const comparing = !id("strength-bar").hidden;
    const pan = name === "pan" || !!draft;
    id("mask-pan-tip").hidden = comparing || !pan;
    for (const element of [id("flood-label"), delta, id("flood-value")]) {
      element.hidden = comparing || pan || name !== "flood";
    }
    for (const element of [id("brush-label"), size, id("brush-value")]) {
      element.hidden = comparing || pan || name === "flood";
    }
    cursor.classList.toggle("erase", name === "eraser");
    cursor.classList.toggle("protect", name === "protect");
    cursor.hidden = true;
  }
  for (const key of Object.keys(hints)) id(key).onclick = () => {
    if (drag || draft) return;
    setTool(key);
    form.scrollTop = 0;
  };
  size.oninput = () => { id("brush-value").textContent = size.value + " px"; };
  delta.oninput = () => { id("flood-value").value = delta.value; };
  radius.oninput = () => { id("radius-value").value = radius.value + " px"; };
  strength.oninput = () => {
    id("denoise-value").value = strength.step === "any" ? strength.value : Number(strength.value).toFixed(2);
  };

  function point(event) {
    const rect = layers.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    const inside = x >= 0 && y >= 0 && x < rect.width && y < rect.height;
    cursor.hidden = !inside || event.pointerType === "touch" || tool === "pan" || tool === "flood" || !!draft || pending;
    if (!cursor.hidden) {
      const viewport = stage.getBoundingClientRect();
      cursor.style.left = (event.clientX - viewport.left) + "px";
      cursor.style.top = (event.clientY - viewport.top) + "px";
      cursor.style.width = cursor.style.height = (Number(size.value) * rect.width / mask.width) + "px";
    }
    return {x: x * mask.width / rect.width, y: y * mask.height / rect.height, inside};
  }

  function draw(stroke, p, last) {
    const target = stroke.protect ? guardCtx : ctx;
    target.strokeStyle = target.fillStyle = stroke.protect ? "#32d6ff" : stroke.erase ? "#000" : "#fff";
    target.beginPath();
    if (last) {
      target.lineWidth = stroke.size;
      target.lineCap = "round";
      target.moveTo(last.x, last.y);
      target.lineTo(p.x, p.y);
      target.stroke();
    } else {
      target.arc(p.x, p.y, stroke.size / 2, 0, Math.PI * 2);
      target.fill();
    }
    if (guard || stroke.protect) subtractGuard();
  }
  function subtractGuard() {
    ctx.globalCompositeOperation = "destination-out";
    ctx.drawImage(guardLayer, 0, 0);
    ctx.globalCompositeOperation = "source-over";
  }
  // 保護ブラシの半透明の縁も選択外として完全に固定する。
  function paintGuard(value) {
    guard = value;
    guardCtx.clearRect(0, 0, mask.width, mask.height);
    if (!guard) return;
    const layer = guardCtx.createImageData(mask.width, mask.height);
    for (let i = 0; i < guard.length; i++) {
      if (!guard[i]) continue;
      layer.data[4 * i] = 50;
      layer.data[4 * i + 1] = 214;
      layer.data[4 * i + 2] = layer.data[4 * i + 3] = 255;
    }
    guardCtx.putImageData(layer, 0, 0);
    subtractGuard();
  }
  function snapshot() {
    return {pixels:MaskTools.read(ctx.getImageData(0, 0, mask.width, mask.height).data), guard};
  }
  // 写真や本文は複製しない。1画素1バイトの選択履歴を直近24回に絞り、変更のない保護は共有する。
  function remember(before = snapshot()) {
    fileRequest++;
    history.push(before);
    if (history.length > 24) history.shift();
  }
  function paintPixels(pixels) {
    const layer = ctx.createImageData(mask.width, mask.height);
    for (let i = 0; i < pixels.length; i++) {
      layer.data[4 * i] = layer.data[4 * i + 1] = layer.data[4 * i + 2] = pixels[i];
      layer.data[4 * i + 3] = 255;
    }
    ctx.putImageData(layer, 0, 0);
  }
  function restoreSnapshot(state) {
    paintPixels(state.pixels);
    paintGuard(state.guard);
    countPixels();
  }
  function countPixels() {
    selected = 0;
    const pixels = ctx.getImageData(0, 0, mask.width, mask.height).data;
    for (let i = 0; i < pixels.length; i += 4) if (pixels[i] > 0) selected++;
    const percent = selected * 100 / (mask.width * mask.height);
    id("mask-coverage").value = percent && percent < .1 ? "0.1%未満" : percent.toFixed(1) + "%";
    const busy = pending || !!draft;
    undo.disabled = busy || !history.length;
    clear.disabled = busy || !selected;
    id("release-guard").hidden = !guard;
    for (const field of [id("release-guard"), id("restore-mask"), id("load-mask"), maskFile, radius, size, submit, compare]) {
      field.disabled = busy;
    }
    id("grow-mask").disabled = id("shrink-mask").disabled = busy || !selected;
    id("save-mask").disabled = busy || !selected || selected === mask.width * mask.height;
  }
  function showDraft(before, pixels, label) {
    fileRequest++;
    draft = before;
    paintPixels(pixels);
    countPixels();
    id("mask-tools").hidden = true;
    id("mask-preview").hidden = false;
    id("mask-accept").disabled = !selected || selected === pixels.length;
    id("mask-preview-label").textContent = id("mask-accept").disabled
      ? (selected ? "全面が選ばれています" : "範囲が空です") : label + " · " + id("mask-coverage").value;
    setTool(tool);
    dialog.querySelector(".paint-layout").scrollTop = 0;
    id("mask-reject").focus({preventScroll:true});
  }
  function finishDraft(accept) {
    if (!draft || drag) return;
    const before = draft;
    draft = null;
    id("mask-tools").hidden = false;
    id("mask-preview").hidden = true;
    id("mask-preview-label").textContent = "";
    if (accept) {
      remember(before);
      countPixels();
    } else restoreSnapshot(before);
    setTool(tool);
    id(tool).focus({preventScroll:true});
  }
  id("mask-accept").onclick = () => finishDraft(true);
  id("mask-reject").onclick = () => finishDraft(false);
  stage.onpointerdown = event => {
    if (pending || drag || event.button > 1) return;
    const p = point(event);
    const moving = event.button === 1 || tool === "pan" || !!draft;
    if (!moving && !p.inside) return;
    event.preventDefault();
    error();
    if (!moving && tool === "flood") {
      const index = Math.floor(p.y) * mask.width + Math.floor(p.x);
      const before = snapshot();
      const rgb = base.getContext("2d").getImageData(0, 0, mask.width, mask.height).data;
      try {
        showDraft(before, MaskTools.flood(before.pixels, guard, rgb, mask.width, index, Number(delta.value)), "輪郭");
      } catch (problem) { error(problem.message); }
      return;
    }
    stage.setPointerCapture(event.pointerId);
    if (moving) {
      cursor.hidden = true;
      drag = {id: event.pointerId, x: event.clientX - panX, y: event.clientY - panY};
    } else {
      remember();
      const stroke = {size: Number(size.value), erase: tool === "eraser", protect:tool === "protect", last:p};
      drag = {id: event.pointerId, stroke};
      draw(stroke, p);
    }
  };
  stage.onpointermove = event => {
    if (!drag) { point(event); return; }
    if (event.pointerId !== drag.id) return;
    if (drag.stroke) {
      const p = point(event);
      draw(drag.stroke, p, drag.stroke.last);
      drag.stroke.last = p;
    } else {
      panX = event.clientX - drag.x;
      panY = event.clientY - drag.y;
      layout();
    }
  };
  stage.onpointerup = stage.onpointercancel = stage.onlostpointercapture = event => {
    if (drag?.id !== event.pointerId) return;
    if (drag.stroke?.protect) {
      const layer = guardCtx.getImageData(0, 0, mask.width, mask.height).data;
      const value = new Uint8Array(layer.length / 4);
      for (let i = 0; i < value.length; i++) value[i] = layer[4 * i + 3] ? 1 : 0;
      paintGuard(value);
    }
    if (drag.stroke) countPixels();
    drag = null;
  };
  stage.onpointerleave = () => { cursor.hidden = true; };
  undo.onclick = () => {
    if (drag || !history.length) return;
    fileRequest++;
    error();
    restoreSnapshot(history.pop());
  };
  clear.onclick = () => {
    if (drag) return;
    remember();
    error();
    ctx.clearRect(0, 0, mask.width, mask.height);
    countPixels();
  };
  id("release-guard").onclick = () => {
    if (drag) return;
    remember();
    error();
    paintGuard(null);
    countPixels();
    if (tool === "protect") setTool("brush");
  };
  id("restore-mask").onclick = () => {
    if (drag) return;
    remember();
    error();
    const prior = source.edit.selection;
    if (!guard) restoreSnapshot(prior);
    else restoreSnapshot({pixels: MaskTools.exclude(prior.pixels, guard), guard});
  };
  for (const [key, sign] of [["grow-mask", 1], ["shrink-mask", -1]]) {
    id(key).onclick = () => {
      if (drag) return;
      error();
      const before = snapshot();
      const amount = Number(radius.value) * sign;
      showDraft(before, MaskTools.resize(before.pixels, guard, mask.width, amount), (sign > 0 ? "+" : "") + amount + " px");
    };
  }
  id("save-mask").onclick = () => {
    if (drag || !source || draft || !dialog.open) return;
    const mode = source.mode || "general";
    const link = document.createElement("a");
    link.download = "anima-mask-" + mode + "-" + Date.now() + ".png";
    link.href = mask.toDataURL("image/png");
    link.click();
  };
  id("load-mask").onclick = () => { if (!drag) maskFile.click(); };
  maskFile.onchange = async () => {
    const file = maskFile.files[0];
    maskFile.value = "";
    if (!file || !source || !dialog.open || draft || pending || drag || comparison) return;
    const request = ++fileRequest;
    const mode = source.mode || "general";
    const current = () => request === fileRequest && dialog.open && !pending && !drag && !draft && !comparison;
    if (!await confirmStudioPng(mode, false, true) || !current()) return;
    error();
    let image;
    try {
      const bytes = await studioPngHeader(file, true);
      if (!current()) return;
      image = await createImageBitmap(new Blob([bytes.buffer], {type:"image/png"}));
      if (!current()) return;
      const pixels = studioMaskPixels(image, mask.width, mask.height);
      showDraft(snapshot(), MaskTools.exclude(pixels, guard), "マスク読込");
    } catch (problem) {
      if (current()) error(problem instanceof DOMException ? "マスクのPNGを読み込めませんでした。" : problem.message);
    } finally {
      image?.close();
    }
  };
  id("copy-prompt").onclick = () => { prompt.value = id("prompt").value; prompt.focus(); };
  dialog.onkeydown = event => {
    if (event.repeat || event.isComposing || pending || drag) return;
    if (comparison) {
      if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
        event.preventDefault();
        const direction = event.key === "ArrowLeft" ? -1 : 1;
        const count = comparison.items.length;
        selectImage((comparison.index + direction + count) % count);
      }
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (draft) {
      if (event.key.toLowerCase() === "z" && !event.target.matches("textarea,input")) {
        event.preventDefault();
        finishDraft(false);
      }
      return;
    }
    if (event.key === "Enter") {
      event.preventDefault();
      form.requestSubmit();
    } else if (event.key.toLowerCase() === "z" && !event.target.matches("textarea,input")) {
      event.preventDefault();
      undo.click();
    }
  };

  // 塗り残しや消しゴムを反映した実際のマスクから、比較用の拡大範囲を決める。
  function selectionRegion() {
    const {width, height} = mask;
    const pixels = ctx.getImageData(0, 0, width, height).data;
    let left = width, top = height, right = 0, bottom = 0;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (!pixels[4 * (y * width + x)]) continue;
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x);
        bottom = Math.max(bottom, y);
      }
    }
    const side = Math.max(64, Math.ceil(Math.max(right - left + 1, bottom - top + 1) * 1.5));
    const w = Math.min(side, width);
    const h = Math.min(side, height);
    const x = Math.max(0, Math.min(width - w, (left + right + 1 - w) / 2));
    const y = Math.max(0, Math.min(height - h, (top + bottom + 1 - h) / 2));
    return {x, y, w, h};
  }

  id("strength-focus").onclick = () => {
    if (!comparison || drag) return;
    const {x, y, w, h} = comparison.region;
    const viewW = stage.clientWidth - 20, viewH = stage.clientHeight - 20;
    const scale = Math.min(viewW / mask.width, viewH / mask.height, 1);
    zoom = Math.max(1, Math.min(12, Math.min(viewW / w, viewH / h) / scale));
    panX = (mask.width / 2 - x - w / 2) * scale * zoom;
    panY = (mask.height / 2 - y - h / 2) * scale * zoom;
    layout();
  };
  function selectImage(index) {
    if (!comparison || drag) return;
    comparison.index = index;
    const item = comparison.items[index];
    // 表示倍率・位置を動かさず、絵だけを同じキャンバスで差し替える。
    base.getContext("2d").drawImage(item.image, 0, 0);
    for (const group of [options, tiles]) {
      Array.from(group.children).forEach((button, i) => button.setAttribute("aria-pressed", String(i === index)));
    }
    id("strength-current").textContent = index
      ? "修正強度 " + item.denoise.toFixed(2) + " · " + item.seconds.toFixed(2) + " 秒"
      : "原画を表示中";
    use.disabled = index === 0;
  }

  function comparisonView(enabled) {
    for (const element of [form, id("mask-tools"), mask, guardLayer]) {
      element.hidden = enabled;
    }
    for (const key of ["strength-results", "strength-bar", "strength-focus"]) id(key).hidden = !enabled;
    id("inpaint-title").textContent = enabled ? "強度を比較" : "部分修正";
    stage.parentElement.setAttribute("aria-label", enabled ? "強度別のプレビュー" : "範囲を塗る");
    setTool(enabled ? "pan" : "brush");
    dialog.querySelector(".paint-layout").scrollTop = 0;
    if (!enabled) {
      comparison = null;
      options.replaceChildren();
      tiles.replaceChildren();
      for (const key of ["strength-error", "strength-seed", "strength-saved", "strength-current"]) {
        id(key).textContent = "";
      }
    }
  }
  function showComparison({items, warning}) {
    const region = selectionRegion();
    comparison = {items: [{image: originalImage}, ...items], region, index: 1};
    const {x, y, w, h} = region;
    comparison.items.forEach((item, index) => {
      const name = index ? item.denoise.toFixed(2) : "原画";
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = name;
      button.dataset.strength = index ? name : "original";
      button.setAttribute("aria-label", index ? "強度 " + name : name);
      const tile = button.cloneNode(true);
      const crop = document.createElement("canvas");
      crop.width = crop.height = 320;
      const scale = crop.width / Math.max(w, h);
      crop.getContext("2d").drawImage(item.image, x, y, w, h,
        (crop.width - w * scale) / 2, (crop.height - h * scale) / 2, w * scale, h * scale);
      tile.prepend(crop);
      button.onclick = tile.onclick = () => selectImage(index);
      options.append(button);
      tiles.append(tile);
    });
    id("strength-seed").textContent = "Seed " + items[0].seed;
    id("strength-saved").textContent = items.length + "枚を別々のPNGに保存しました。";
    id("strength-error").hidden = !warning;
    id("strength-error").textContent = warning || "";
    comparisonView(true);
    // 中央の強度を最初の比較点にする。途中で止まった場合も取得済みの候補から選ぶ。
    selectImage(items.length >= 2 ? 2 : 1);
    layout();
  }
  id("strength-back").onclick = () => {
    if (drag || !comparison) return;
    const item = comparison.items[comparison.index];
    seed.value = comparison.items[1].seed;
    if (item.denoise) {
      strength.value = item.denoise;
      strength.oninput();
    }
    base.getContext("2d").drawImage(originalImage, 0, 0);
    comparisonView(false);
    form.scrollTop = 0;
    layout();
  };
  use.onclick = () => {
    if (pending || drag || !comparison?.index) return;
    onChoose(source, comparison.items[comparison.index]);
    close();
  };

  function setPending(value) {
    pending = value;
    if (value) dialog.setAttribute("aria-busy", "true");
    else dialog.removeAttribute("aria-busy");
    for (const field of dialog.querySelectorAll("button,input,textarea")) field.disabled = value;
    if (!value && dialog.open) {
      layout();
      countPixels();
    }
  }
  function close() {
    fileRequest++;
    if (dialog.open) dialog.close();
    drag = source = originalImage = null;
    guard = draft = null;
    id("mask-details").open = false;
    id("mask-tools").hidden = false;
    id("mask-preview").hidden = id("release-guard").hidden = true;
    id("mask-preview-label").textContent = "";
    if (comparison) comparisonView(false);
    id("strength-offer").hidden = true;
    id("copy-prompt").textContent = "元の文章を使う";
    id("restore-mask").hidden = true;
    id("paint-settings").textContent = id("paint-dimensions").textContent = "";
    history = [];
    selected = 0;
    form.reset();
    base.width = base.height = mask.width = mask.height = guardLayer.width = guardLayer.height = 1;
    layers.removeAttribute("style");
    cursor.hidden = true;
    cursor.removeAttribute("style");
    id("fit-mask").textContent = "100%";
    error();
  }
  dialog.oncancel = event => {
    event.preventDefault();
    if (draft) return finishDraft(false);
    if (!pending) close();
  };
  id("inpaint-cancel").onclick = id("paint-close").onclick = close;

  function open(item, image, text, settings, restore) {
    if (pending || dialog.open) return;
    const saved = restore && studioMaskPixels(restore.mask, image.naturalWidth, image.naturalHeight);
    source = item;
    originalImage = image;
    id("strength-offer").hidden = false;
    id("copy-prompt").textContent = restore ? "生成欄の文章を使う" :
      item.mode === "adult" ? "入力中の文章を使う" : "元の文章を使う";
    // 連続して別の場所を直すとき、前回の範囲を意図せず描き直さない。
    history = [];
    base.width = mask.width = guardLayer.width = image.naturalWidth;
    base.height = mask.height = guardLayer.height = image.naturalHeight;
    base.getContext("2d").drawImage(image, 0, 0);
    id("paint-dimensions").textContent = mask.width + " × " + mask.height;
    id("paint-settings").textContent = settings;
    id("restore-mask").hidden = !item.edit?.selection;
    prompt.value = item.edit?.prompt ?? text;
    seed.value = restore?.seed ?? "";
    const level = restore?.denoise ?? item.edit?.denoise ?? 0.65;
    strength.step = Number.isInteger(level * 20) ? "0.05" : "any";
    strength.value = level;
    strength.oninput();
    size.oninput();
    radius.oninput();
    delta.oninput();
    if (saved) {
      remember();
      paintPixels(saved);
    }
    setTool("brush");
    error();
    dialog.showModal();
    dialog.querySelector(".paint-layout").scrollTop = form.scrollTop = 0;
    fit();
    countPixels();
  }

  async function runEdit(batch) {
    if (pending || draft || drag || !source || comparison || (batch && id("strength-offer").hidden)) return;
    if (!selected) return error("描き直したい範囲をブラシで塗ってください。");
    if (selected === mask.width * mask.height) return error("画像の一部を塗らずに残してください。");
    if (!prompt.value.trim()) return error("修正用のプロンプトを入力してください。");
    if (seed.value && (!/^[0-9]{1,10}$/.test(seed.value) || Number(seed.value) >= 2 ** 32)) {
      return error("シード値は0〜4294967295の整数か、空欄にしてください。");
    }
    error();
    fileRequest++;
    setPending(true);
    const button = batch ? compare : submit;
    let label = "修正中";
    const start = performance.now();
    const elapsed = () => {
      button.textContent = label + " · " + Math.floor((performance.now() - start) / 1000) + "秒";
    };
    const progress = (step, level) => {
      label = "比較中 " + step + "/3 · " + level.toFixed(2);
      elapsed();
    };
    elapsed();
    const timer = setInterval(elapsed, 1000);
    try {
      const edit = {prompt: prompt.value.trim(), denoise: Number(strength.value), selection:snapshot()};
      const results = await onApply(source, {
        source: source.url, mask: mask.toDataURL("image/png"), width: mask.width, height: mask.height,
        prompt: edit.prompt, denoise: edit.denoise, seed: seed.value ? Number(seed.value) : null
      }, edit, batch ? progress : null);
      if (batch && results && dialog.open) showComparison(results);
      else close();
    } catch (problem) {
      if (dialog.open) error(problem.message);
    } finally {
      clearInterval(timer);
      button.textContent = batch ? "強度を比較" : "修正する";
      setPending(false);
      if (comparison) options.children[comparison.index].focus({preventScroll: true});
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    runEdit(false);
  };
  compare.onclick = () => runEdit(true);
  return {open, close};
}
