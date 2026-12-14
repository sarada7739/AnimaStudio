"use strict";

// 参照元はブラウザー内で向きを反映して描き直し、撮影情報や元のファイル名を送らない。
async function referencePixels(input) {
  const fromFile = input instanceof File;
  const image = input instanceof HTMLImageElement ? input : new Image();
  if (fromFile && !["image/jpeg", "image/png", "image/webp"].includes(input.type)) {
    throw new Error("PNG・JPEG・WebPの画像を選んでください。");
  }
  const url = fromFile ? URL.createObjectURL(input) : null;
  try {
    if (image !== input) {
      image.src = url || input.image;
      await image.decode().catch(() => { throw new Error("画像を読み込めません。別の画像を選んでください。"); });
    }
    const {naturalWidth:w, naturalHeight:h} = image;
    const scale = Math.min(1, 1536 / Math.max(w, h));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    if (Math.min(canvas.width, canvas.height) < 32) {
      throw new Error("長辺を1536px以内に収めたとき、短辺が32px以上になる画像を選んでください。");
    }
    const ctx = canvas.getContext("2d", {alpha:false});
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas;
  } finally {
    if (url) URL.revokeObjectURL(url);
  }
}

function createReferencePanel({busy, current, changed, detect, isAnima=()=>true, canRedraw=isAnima, prefixChanged=()=>{}}) {
  const $ = id => document.getElementById("reference-" + id);
  const panel = $("panel");
  panel.innerHTML = `
    <input id="reference-file" type="file" accept="image/png,image/jpeg,image/webp" hidden>
    <div id="reference-selection" hidden>
      <button type="button" id="reference-open" aria-haspopup="dialog">
        <canvas id="reference-face" width="96" height="96" aria-hidden="true"></canvas>
        <span>参照中の人物を調整<small id="reference-summary"></small></span>
      </button>
      <button type="button" id="reference-remove" class="text-button">解除</button>
    </div>
    <section id="reference-character" aria-label="人物の描き直し" hidden>
      <p id="reference-warning" role="status" hidden></p>
      <p id="reference-crop-hint" hidden>見本に顔が収まっていないときは「参照中の人物を調整」で枠を合わせてください。</p>
      <div id="reference-angles">
        <label>顔の向き<select id="reference-direction"></select></label>
        <label>表情<select id="reference-expression"></select></label>
        <label>カメラ角度<select id="reference-camera"></select></label>
      </div>
      <div class="row">
        <label for="reference-traits">人物の特徴（英語）</label>
        <button type="button" id="reference-read">特徴を読み取る</button>
      </div>
      <textarea id="reference-traits" rows="2" spellcheck="false" autocomplete="off"
        placeholder="例　short black hair, amber eyes"></textarea>
      <label id="reference-clothes"><input type="checkbox" id="reference-use-outfit">服装の特徴も引き継ぐ</label>
      <textarea id="reference-outfit" rows="2" spellcheck="false" autocomplete="off" hidden
        aria-label="服装の特徴（英語）" placeholder="例　red scarf, white jacket"></textarea>
      <p id="reference-read-status" role="status"></p>
      <p id="reference-additions" hidden>本文の前に追加する内容<span id="reference-prefix" lang="en"></span></p>
    </section>
    <div id="reference-actions">
      <button type="button" id="reference-add" aria-haspopup="dialog">
        <svg aria-hidden="true"><use href="#landscape"/></svg>
        <span id="reference-label">参照画像を選ぶ</span>
        <small>貼り付け<span>・ドロップ</span>も可</small>
      </button>
      <button type="button" id="reference-preview" class="text-button" aria-haspopup="dialog" hidden>プレビューを使う</button>
    </div>
    <p id="reference-error" role="alert" hidden></p>`;
  const dialog = document.createElement("dialog");
  dialog.id = "reference-dialog";
  dialog.className = "extra-panel";
  dialog.setAttribute("aria-labelledby", "reference-title");
  dialog.innerHTML = `
    <header class="row">
      <h2 id="reference-title">同じ人物で別の場面を描く</h2>
      <button type="button" aria-label="閉じる" id="reference-close">×</button>
    </header>
    <p id="reference-loading" role="status">画像を読み込んでいます…</p>
    <div class="extra-body" id="reference-body" hidden>
      <div id="reference-stage">
        <canvas id="reference-canvas" tabindex="0" aria-label="顔の範囲" aria-describedby="reference-help"></canvas>
      </div>
      <div id="reference-options">
        <label>人物の参照方法
          <select id="reference-placement">
            <option value="character">顔も描き直す（Anima）</option>
            <optgroup label="顔を固定して周囲を変更">
              <option value="keep">顔を固定・元の位置</option>
              <option value="portrait">顔を固定・上半身</option>
              <option value="full">顔を固定・全身</option>
            </optgroup>
          </select>
        </label>
        <p id="reference-redraw"></p>
        <p id="reference-model-warning" role="status" hidden></p>
        <p id="reference-help"><span id="reference-manual" hidden>顔を検出できませんでした。</span>顔と前髪を枠で囲みます。枠内をドラッグして移動し、白い点で大きさを調整してください。枠の外をタップするか、矢印キーでも移動できます。</p>
        <div id="reference-size">
          <label>枠の幅<input id="reference-rx" type="range" min="0.03" max="0.5" step="0.005"></label>
          <label>枠の高さ<input id="reference-ry" type="range" min="0.03" max="0.5" step="0.005"></label>
        </div>
        <label><span class="row"><span id="reference-strength-label"></span><output id="reference-percent" for="reference-strength"></output></span>
          <input id="reference-strength" type="range" min="0.5" max="1" step="0.05">
        </label>
        <p id="reference-fixed">100%で枠の中心を保護します。顔の向きはそのままに、背景・服装・動作をプロンプトで指定してください。</p>
      </div>
    </div>
    <footer class="row">
      <span id="reference-mode"></span>
      <button type="button" id="reference-cancel">キャンセル</button>
      <button type="button" id="reference-apply" class="extra-submit">この人物を使う</button>
    </footer>`;
  document.body.append(dialog);
  const file = $("file");
  const canvas = $("canvas");
  const face = $("face");
  const placement = $("placement");
  const strength = $("strength");
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  const active = () => !busy() && (!window.mobileAccess || window.mobileAccess.editing());
  const canOpen = () => !document.hidden && active() && !document.querySelector("dialog[open]");
  let selected = null, draft = null, pixels = null, drag = null, request = null;
  let reading = null, editing = false, faceSource = null, cropFace = false;
  const strengths = {character:0.85, fixed:1};
  const modelWarning = "SDXLの人物参照が未準備です。顔を固定する方法か、Animaのモデルを選んでください。";
  $("model-warning").textContent = $("warning").textContent = modelWarning;
  const choices = {
    direction:[
      ["正面","facing the viewer"],["斜め","three-quarter view of the face"],
      ["横顔","side profile"],["左向き","face turned to the left"],["右向き","face turned to the right"],
      ["上向き","head tilted up, looking up"],["下向き","head tilted down, looking down"],
      ["振り向く","looking back over the shoulder"]
    ],
    expression:[
      ["微笑み","gentle smile"],["笑顔","bright smile"],["大笑い","laughing"],["真顔","neutral expression"],
      ["真剣","serious expression"],["驚き","surprised expression"],["怒り","angry expression"],
      ["悲しみ","sad expression"],["涙","tearful eyes"],["照れ","shy smile, blushing"],["目を閉じる","closed eyes"]
    ],
    camera:[
      ["目の高さ","eye-level shot"],["見上げる","low angle shot from below"],["見下ろす","high angle shot from above"],
      ["真上","overhead shot"],["真下","worm's-eye view"],["後ろから","shot from behind"],["傾ける","dutch angle"]
    ]
  };
  for (const [id, items] of Object.entries(choices)) {
    $(id).add(new Option("指定なし", ""));
    for (const [label, value] of items) $(id).add(new Option(label, value));
  }

  function prefix() {
    if (selected?.placement !== "character") return "";
    return [$("traits").value.trim(), $("use-outfit").checked ? $("outfit").value.trim() : "",
      $("direction").value, $("expression").value, $("camera").value].filter(Boolean).join(", ");
  }

  function showPrefix() {
    $("outfit").hidden = !$("use-outfit").checked;
    const text = prefix();
    $("additions").hidden = !text;
    $("prefix").textContent = text;
  }

  function readStatus(message) {
    $("read-status").textContent = message || "画像の特徴はPC内で読み取ります。手入力でも指定できます。";
  }

  function clearCharacter() {
    reading?.abort();
    reading = null;
    for (const key of Object.keys(choices)) $(key).value = "";
    $("traits").value = $("outfit").value = "";
    $("use-outfit").checked = false;
    readStatus();
    showPrefix();
  }

  $("character").oninput = () => {
    showPrefix();
    prefixChanged();
  };

  $("read").onclick = async () => {
    if (!canOpen() || selected?.placement !== "character") return;
    if (reading) {
      reading.abort();
      return;
    }
    const controller = reading = new AbortController();
    const {signal} = controller;
    const timeout = setTimeout(() => controller.abort(new DOMException("時間切れ", "TimeoutError")), 60000);
    readStatus("PC内で画像を確認しています…");
    update();
    prefixChanged();
    try {
      const response = await studioFetch("/api/traits", {
        method:"POST", cache:"no-store", redirect:"error", signal,
        headers:{"X-Studio-Session":studioRandomKey(), "Content-Type":"application/json"},
        body:JSON.stringify({image:selected.image})
      });
      const result = await response.json();
      if (reading !== controller) return;
      signal.throwIfAborted();
      if (!response.ok || typeof result?.traits !== "string" || typeof result.outfit !== "string") {
        readStatus(result?.error || "特徴を読み取れませんでした。英語で直接入力することもできます。");
        return;
      }
      $("traits").value = result.traits;
      $("outfit").value = result.outfit;
      showPrefix();
      readStatus(result.traits || result.outfit ? "推定した特徴を確認し、違うところを直してください。" :
        "特徴が見つかりませんでした。英語で直接入力してください。");
    } catch {
      if (reading !== controller) return;
      if (signal.aborted) readStatus(signal.reason?.name === "TimeoutError" ?
        "読み取りが1分を超えました。もう一度試すか、手入力してください。" : "読み取りを取り消しました。");
      else readStatus("読み取りに失敗しました。PCとの接続を確認してください。");
    } finally {
      clearTimeout(timeout);
      if (reading === controller) {
        reading = null;
        update();
        prefixChanged();
      }
    }
  };

  function showSelection() {
    if (!selected) return;
    const {placement:key, strength:value, x, y, rx, ry} = selected;
    const label = Array.from(placement.options).find(item => item.value === key).textContent;
    $("summary").textContent = label + " · " + Math.round(value * 100) + "%";
    if (!faceSource) return;
    const {naturalWidth:w, naturalHeight:h} = faceSource;
    const ctx = face.getContext("2d");
    ctx.clearRect(0, 0, face.width, face.height);
    if (key === "character" && !cropFace) {
      const scale = Math.min(face.width/w, face.height/h);
      ctx.drawImage(faceSource, (face.width-w*scale)/2, (face.height-h*scale)/2, w*scale, h*scale);
      return;
    }
    // SDXLの顔参照は、生成時と同じく12%の余白を取り画像端を灰色で補う。
    const padded = key === "character" && cropFace;
    const side = Math.max(rx * w, ry * h) * 2 * (padded ? 1.12 : 1);
    if (padded) {
      ctx.fillStyle = "#7f7f7f";
      ctx.fillRect(0, 0, face.width, face.height);
    }
    ctx.drawImage(faceSource, x*w - side/2, y*h - side/2, side, side, 0, 0, face.width, face.height);
  }

  function update() {
    // モデルを切り替えても、画像や顔の枠、表情の指定は引き継ぐ。
    const crop = !isAnima() && canRedraw();
    if (cropFace !== crop) {
      cropFace = crop;
      placement.options[0].textContent = crop ? "顔も描き直す（SDXL）" : "顔も描き直す（Anima）";
      showSelection();
      if (draft) showPlacement();
    }
    for (const input of panel.querySelectorAll("button,textarea,select,input")) {
      input.disabled = busy() || (input.tagName === "TEXTAREA" && !!reading);
    }
    $("read").textContent = reading ? "取り消す" : "特徴を読み取る";
    $("warning").hidden = selected?.placement !== "character" || canRedraw();
    $("crop-hint").hidden = selected?.placement !== "character" || !cropFace;
    $("model-warning").hidden = draft?.placement !== "character" || canRedraw();
    $("preview").hidden = !current()?.naturalWidth;
    $("apply").disabled = busy() || !draft;
  }

  function discard() {
    request?.abort();
    request = draft = pixels = drag = null;
    canvas.width = canvas.height = 1;
    if (dialog.open) dialog.close();
  }

  function restore(reference, preserve=false) {
    discard();
    if (!preserve) clearCharacter();
    file.value = "";
    $("error").hidden = true;
    face.getContext("2d").clearRect(0, 0, face.width, face.height);
    faceSource = null;
    $("selection").hidden = !reference;
    $("character").hidden = reference?.placement !== "character";
    $("label").textContent = reference ? "画像を変更" : "参照画像を選ぶ";
    selected = reference ? {...reference} : null;
    if (selected) {
      showSelection();
      const saved = selected;
      const image = new Image();
      image.onload = () => {
        if (selected !== saved) return;
        faceSource = image;
        showSelection();
      };
      image.src = saved.image;
    } else $("summary").textContent = "";
    update();
  }

  function usesFrame() {
    return draft && (draft.placement !== "character" || cropFace);
  }

  function draw() {
    const w = canvas.width, h = canvas.height;
    const x = draft.x*w, y = draft.y*h, rx = draft.rx*w, ry = draft.ry*h;
    const ctx = canvas.getContext("2d");
    const unit = w / (canvas.clientWidth || w);
    ctx.drawImage(pixels, 0, 0);
    if (!usesFrame()) return;
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.ellipse(x, y, rx, ry, 0, 0, 2*Math.PI);
    ctx.fillStyle = "rgba(5, 7, 14, .53)";
    ctx.fill("evenodd");
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, 0, 0, 2*Math.PI);
    ctx.lineWidth = 2*unit;
    ctx.strokeStyle = "#74e6cf";
    ctx.stroke();
    ctx.fillStyle = "white";
    ctx.strokeStyle = "#164338";
    ctx.lineWidth = unit;
    for (const [cx,cy] of [[x-rx,y],[x+rx,y],[x,y-ry],[x,y+ry]]) {
      ctx.beginPath();
      ctx.arc(cx, cy, 5*unit, 0, 2*Math.PI);
      ctx.fill();
      ctx.stroke();
    }
    $("rx").value = draft.rx;
    $("ry").value = draft.ry;
  }

  function showPlacement() {
    const character = draft.placement === "character";
    const frame = usesFrame();
    $("help").hidden = $("size").hidden = !frame;
    $("fixed").hidden = character;
    $("redraw").hidden = !character;
    $("redraw").textContent = cropFace ?
      "枠の周りから顔や髪の特徴を取り込み、顔を新しく描きます。次の画面で向きや表情を選べます。" :
      "画像全体を参考にして顔も描き直します。人物が1人の絵が向いています。次の画面で顔の向きや表情、カメラの角度を選べます。";
    $("strength-label").textContent = character ? "参照の強さ" : "顔を残す強さ";
    canvas.tabIndex = frame ? 0 : -1;
    canvas.setAttribute("aria-label", frame ? "顔の範囲" : "参照画像全体");
    canvas.setAttribute("aria-describedby", frame ? "reference-help" : "reference-redraw");
    strength.value = draft.strength;
    $("percent").textContent = Math.round(draft.strength * 100) + "%";
    draw();
  }

  // 読み込み中に閉じたり区分を変えたりしても、古い画像や検出結果を次の枠に適用しない。
  async function open(input) {
    if (!input || !canOpen()) return;
    request = new AbortController();
    const {signal} = request;
    editing = input === selected;
    $("error").hidden = true;
    $("loading").hidden = false;
    $("body").hidden = true;
    $("mode").textContent = document.getElementById("editor").elements.mode.value === "adult" ? "成人向け" : "一般向け";
    update();
    dialog.showModal();
    try {
      const source = await referencePixels(input);
      if (signal.aborted || !dialog.open) return;
      const {width:w, height:h} = source;
      const image = editing ? input.image : source.toDataURL("image/png");
      if (!image.startsWith("data:image/png;base64,") || image.length > 22 + Math.ceil(8 * 1024**2 / 3) * 4) {
        throw new Error("変換後のPNGが8 MiBを超えています。少し縮小してから選び直してください。");
      }
      let bounds;
      if (!editing && detect) {
        try { bounds = await detect(source, signal); }
        catch { /* 検出できなかった場合も手動で範囲を選べる。 */ }
      }
      if (signal.aborted || !dialog.open) return;
      if (!active()) return discard();
      const side = Math.min(w, h);
      const found = bounds && [bounds.x,bounds.y,bounds.rx,bounds.ry].every(Number.isFinite);
      $("manual").hidden = editing || !!found;
      const start = found ? bounds : {x:0.5, y:0.35, rx:0.18*side/w, ry:0.22*side/h};
      draft = editing ? {...selected} : {
        image, x:clamp(start.x, 0, 1), y:clamp(start.y, 0, 1),
        rx:clamp(start.rx, 0.03, 0.5), ry:clamp(start.ry, 0.03, 0.5), placement:"character", strength:0.85
      };
      strengths.character = draft.placement === "character" ? draft.strength : 0.85;
      strengths.fixed = draft.placement === "character" ? 1 : draft.strength;
      pixels = source;
      canvas.width = w;
      canvas.height = h;
      placement.value = draft.placement;
      $("loading").hidden = true;
      $("body").hidden = false;
      showPlacement();
      update();
      (usesFrame() ? canvas : placement).focus({preventScroll:true});
    } catch (error) {
      if (signal.aborted) return;
      discard();
      $("error").textContent = error instanceof DOMException ? "画像を読み込めません。別の画像を選んでください。" : error.message;
      $("error").hidden = false;
      $("error").scrollIntoView({block:"nearest"});
    }
  }

  function point(event) {
    const rect = canvas.getBoundingClientRect();
    return {x:(event.clientX - rect.left)/rect.width, y:(event.clientY - rect.top)/rect.height};
  }
  function move(event) {
    if (!usesFrame() || drag?.id !== event.pointerId) return;
    const {x, y} = point(event);
    if (drag.resize === "rx") draft.rx = clamp(Math.abs(x - draft.x), 0.03, 0.5);
    else if (drag.resize === "ry") draft.ry = clamp(Math.abs(y - draft.y), 0.03, 0.5);
    else {
      draft.x = clamp(x - drag.dx, 0, 1);
      draft.y = clamp(y - drag.dy, 0, 1);
    }
    draw();
  }
  canvas.onpointerdown = event => {
    if (!usesFrame() || drag || event.button !== 0) return;
    const {x, y} = point(event);
    const dx = x - draft.x, dy = y - draft.y;
    const {rx, ry} = draft;
    const hit = event.pointerType === "touch" ? 15 : 9;
    const near = (a,b) => Math.hypot(a*canvas.clientWidth, b*canvas.clientHeight) <= hit;
    const inside = Math.hypot(dx/rx, dy/ry) <= 1;
    const resize = Math.hypot(dx/rx, dy/ry) < 0.5 ? null :
      near(Math.abs(dx) - rx, dy) ? "rx" : near(dx, Math.abs(dy) - ry) ? "ry" : null;
    drag = {id:event.pointerId, resize, dx:inside ? dx : 0, dy:inside ? dy : 0};
    canvas.setPointerCapture(event.pointerId);
    if (!inside && !resize) move(event);
  };
  canvas.onpointermove = move;
  canvas.onlostpointercapture = () => { drag = null; };
  canvas.onkeydown = event => {
    if (!usesFrame()) return;
    const delta = {ArrowLeft:[-1,0], ArrowRight:[1,0], ArrowUp:[0,-1], ArrowDown:[0,1]}[event.key];
    if (!delta) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.05 : 0.005;
    draft.x = clamp(draft.x + delta[0]*step, 0, 1);
    draft.y = clamp(draft.y + delta[1]*step, 0, 1);
    draw();
  };
  for (const key of ["rx","ry"]) $(key).oninput = () => {
    draft[key] = $(key).valueAsNumber;
    draw();
  };
  placement.onchange = () => {
    drag = null;
    draft.placement = placement.value;
    draft.strength = strengths[draft.placement === "character" ? "character" : "fixed"];
    showPlacement();
    update();
  };
  strength.oninput = () => {
    draft.strength = strength.valueAsNumber;
    strengths[draft.placement === "character" ? "character" : "fixed"] = draft.strength;
    $("percent").textContent = Math.round(draft.strength * 100) + "%";
  };

  $("cancel").onclick = $("close").onclick = discard;
  dialog.oncancel = event => { event.preventDefault(); discard(); };
  dialog.onclose = () => { if (!dialog.open && request) discard(); };
  $("apply").onclick = () => {
    if (!draft || document.hidden || !active() || !dialog.open) return;
    const preserve = editing && draft.placement === "character" && selected?.placement === "character";
    restore(draft, preserve);
    changed();
  };
  $("remove").onclick = () => {
    if (!canOpen()) return;
    restore(null);
    changed();
  };
  $("open").onclick = () => open(selected);
  $("preview").onclick = () => open(current());
  $("add").onclick = () => file.click();
  file.onchange = () => {
    const input = file.files[0];
    file.value = "";
    open(input);
  };
  document.addEventListener("paste", event => {
    const pasted = Array.from(event.clipboardData?.files || []).find(item => item.type.startsWith("image/"));
    if (!pasted || !canOpen()) return;
    event.preventDefault();
    open(pasted);
  });
  for (const type of ["dragover","drop"]) document.addEventListener(type, event => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    // 画像ファイルのドロップで制作中のページから移動しない。
    event.preventDefault();
    if (canOpen() && type === "drop") open(event.dataTransfer.files[0]);
  });
  if (window.mobileAccess) new MutationObserver(() => {
    if (document.body.classList.contains("locked")) restore(null);
  }).observe(document.body, {attributes:true, attributeFilter:["class"]});

  return {reset:() => restore(null), restore, update, prefix, reading:() => !!reading,
    settings:() => selected ? {reference:{...selected}} : {}};
}
