"use strict";

// 画面ではカタログのIDだけを扱い、モデルやLoRAのファイルパスは受け取らない。
function createModelPicker(model, qualityTags) {
  const $ = id => document.getElementById(id);
  const familyNames = {anima:"Anima", illustrious:"Illustrious", pony:"Pony", sdxl:"SDXL"};
  const dialog = $("model-dialog");
  const grid = $("model-grid");
  const search = $("model-search");
  const add = $("lora-add");
  const select = $("lora-select");
  const list = $("lora-list");
  const limit = 8;
  let models = new Map();
  let loras = new Map();
  let active = null;
  let chosen = [];
  let previews;
  const profile = () => models.get(model.value);
  const loraName = id => loras.get(id)?.name ?? id;

  function sync(catalog) {
    const previous = profile();
    const previousLoras = loras;
    models = new Map((catalog?.models || []).map(item => [item.id, item]));
    loras = new Map((catalog?.loras || []).map(item => [item.id, item]));
    // 元からあるAnimaの選択肢は、未導入でも復元時の照合に使う。
    const existing = new Set();
    for (const option of Array.from(model.options)) {
      if (option.dataset.local && !models.has(option.value)) option.remove();
      else {
        if (option.dataset.local) option.textContent = models.get(option.value).name;
        existing.add(option.value);
      }
    }
    for (const item of models.values()) {
      if (existing.has(item.id)) continue;
      const option = new Option(item.name, item.id);
      option.dataset.local = "true";
      model.add(option);
    }
    $("model-hint").textContent = (catalog?.skipped ? "対象外のファイル " + catalog.skipped + " 件。 " : "") +
      "モデルやLoRAを追加したら、PCのスタジオを再起動してください。";
    // 見本の追加やLoRAだけの変更で、手動で選んだステップ数を初期化しない。
    const key = item => item && [item.id, item.family, item.steps, item.cfg, item.sampler, item.scheduler,
      item.quality_tags, item.quality_labels];
    const changed = JSON.stringify(key(previous)) !== JSON.stringify(key(profile()));
    if (!changed && active && JSON.stringify([...previousLoras]) !== JSON.stringify([...loras])) {
      activate({quality_tags:qualityTags.checked, ...settings()});
    }
    return changed;
  }

  // 見える範囲から読み込み、閉じた時点で通信も一時URLも破棄する。
  function closePreviews() {
    previews?.abort();
    previews = null;
    grid.replaceChildren();
    search.value = "";
  }

  async function thumbnail(tile, url, signal) {
    try {
      const response = await studioFetch(url, {signal, cache:"no-store", redirect:"error"});
      if (!response.ok || !response.headers.get("Content-Type")?.startsWith("image/")) return;
      const blob = await response.blob();
      signal.throwIfAborted();
      const image = new Image();
      image.alt = "";
      image.src = URL.createObjectURL(blob);
      signal.addEventListener("abort", () => URL.revokeObjectURL(image.src), {once:true});
      await image.decode();
      if (!signal.aborted) tile.replaceChildren(image);
    } catch { /* 作例がなければ系統名を残す。 */ }
  }

  function filterGallery() {
    const query = search.value.trim().toLowerCase();
    let shown = 0;
    for (const button of grid.children) {
      button.hidden = !button.textContent.toLowerCase().includes(query);
      if (!button.hidden) shown++;
    }
    $("model-count").textContent = shown ? shown + " / " + grid.childElementCount + " 件" : "該当なし";
    grid.scrollTop = 0;
  }

  $("model-open").onclick = () => {
    previews = new AbortController();
    const {signal} = previews;
    const loader = new IntersectionObserver(entries => {
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting || signal.aborted) continue;
        loader.unobserve(target);
        thumbnail(target, target.dataset.thumbnail, signal);
      }
    }, {root:grid, rootMargin:"100px"});
    signal.addEventListener("abort", () => loader.disconnect(), {once:true});
    for (const option of model.options) {
      const item = models.get(option.value);
      if (option.disabled || !item) continue;
      const button = document.createElement("button");
      button.type = "button";
      button.dataset.model = item.id;
      button.setAttribute("aria-pressed", String(option.selected));
      const tile = document.createElement("span");
      tile.className = "model-cover";
      tile.textContent = familyNames[item.family];
      const meta = document.createElement("small");
      const defaults = document.createElement("span");
      defaults.textContent = item.steps[0] + "ステップ · CFG " + item.cfg;
      meta.append(familyNames[item.family] + " · ", defaults);
      const name = document.createElement("strong");
      name.textContent = item.name;
      button.append(tile, meta, name);
      button.onclick = () => {
        if (model.disabled || option.disabled || !option.isConnected) return;
        model.value = item.id;
        model.dispatchEvent(new Event("change"));
        dialog.close();
      };
      grid.append(button);
      if (item.thumbnail?.startsWith("/api/")) {
        tile.dataset.thumbnail = item.thumbnail;
        loader.observe(tile);
      }
    }
    dialog.showModal();
    filterGallery();
  };
  search.oninput = filterGallery;
  $("model-close").onclick = () => dialog.close();
  dialog.addEventListener("close", closePreviews);
  window.addEventListener("pagehide", closePreviews);

  function compatible(item, target = active) {
    return target && item && (item.family === target.family || (item.family === "xl" && target.family !== "anima"));
  }

  function canRestore(saved) {
    // サーバーを再起動して一覧が変わった場合、保存時のLoRAを黙って外さない。
    const target = models.get(saved.model);
    if (target && !target.steps.includes(saved.steps)) return false;
    return !saved.loras?.length || (target && saved.loras.every(item => compatible(loras.get(item.id), target)));
  }

  function update() {
    $("model-caption").hidden = !!models.size;
    $("model-open").hidden = !models.size;
    $("model-open").disabled = model.disabled || !models.size;
    select.disabled = model.disabled || !select.options[1] || chosen.length >= limit;
    add.disabled = select.disabled || !select.value;
    for (const control of list.querySelectorAll("input,button")) control.disabled = model.disabled;
  }

  function choices() {
    const available = [...loras.values()].filter(item => compatible(item) && !chosen.some(p => p.id === item.id));
    const label = chosen.length >= limit ? "上限の8件を選択中" : available.length ? "LoRAを選ぶ" :
      chosen.length ? "すべて選択中" : "対応LoRAなし";
    select.replaceChildren(new Option(label, ""));
    for (const item of available) select.add(new Option(item.name, item.id));
    update();
  }

  function appendRow(item) {
    const row = document.createElement("div");
    row.dataset.lora = item.id;
    const name = document.createElement("span");
    name.textContent = loraName(item.id);
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "×";
    remove.setAttribute("aria-label", name.textContent + " を外す");
    remove.onclick = () => {
      chosen = chosen.filter(p => p !== item);
      row.remove();
      choices();
      select.focus({preventScroll:true});
    };
    const range = document.createElement("input");
    const number = document.createElement("input");
    range.type = "range";
    number.type = "number";
    for (const input of [range, number]) {
      input.min = "-2";
      input.max = "2";
      input.step = input === number ? "any" : "0.01";
      input.value = item.strength;
      input.setAttribute("aria-label", name.textContent + " の強度" + (input === number ? "（数値）" : ""));
      input.oninput = () => {
        if (!input.validity.valid || !Number.isFinite(input.valueAsNumber)) return;
        item.strength = input.valueAsNumber;
        (input === range ? number : range).value = item.strength;
      };
    }
    number.required = true;
    number.title = "強度は −2 から 2 まで";
    const warning = document.createElement("p");
    warning.className = "lora-warning";
    warning.textContent = "強度を −2 から 2 までの数値で入力してください。";
    row.append(name, remove, range, number, warning);
    list.append(row);
  }
  select.onchange = update;
  add.onclick = () => {
    if (add.disabled) return;
    const {id, strength} = loras.get(select.value);
    const item = {id, strength};
    chosen.push(item);
    appendRow(item);
    choices();
    $("lora-note").hidden = true;
  };

  function activate(saved) {
    const previous = active;
    active = profile();
    $("model-settings").hidden = !active;
    $("model-profile").textContent = active ?
      [familyNames[active.family], active.sampler, active.scheduler].join(" · ") : "";
    $("quality-labels").textContent = active?.quality_labels?.join(", ") ?? "masterpiece, best quality";
    if (saved) qualityTags.checked = saved.quality_tags;
    // Anima同士の切替では、これまでどおり手動で選んだ品質タグを引き継ぐ。
    else if (active && !(previous?.family === "anima" && active.family === "anima")) {
      qualityTags.checked = active.quality_tags;
    }
    const requested = saved ? saved.loras || [] : chosen;
    chosen = requested.filter(item => compatible(loras.get(item.id))).map(item => ({...item}));
    list.replaceChildren();
    if (!active) return;
    chosen.forEach(appendRow);
    choices();
    const dropped = requested.length - chosen.length;
    $("lora-note").hidden = !dropped;
    $("lora-note").textContent = dropped ? "非対応のLoRAを" + dropped + "件外しました。" : "";
  }

  // 候補の続行や部分修正に、後から変更した強度が混ざらないようにする。
  function settings() {
    return chosen.length ? {loras:chosen.map(item => ({...item}))} : {};
  }
  function checkStrength() {
    return list.querySelector("input:invalid")?.reportValidity() ?? true;
  }
  return {sync, activate, update, profile, loraName, settings, checkStrength, canRestore};
}
