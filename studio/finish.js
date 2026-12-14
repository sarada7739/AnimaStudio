"use strict";

// 原寸と縦横2倍のどちらでも、保存を指定した画像とサーバー側で照合した寸法を確かめる。
async function prepareFinish(owner, item, scale) {
  if (!item?.image || item.original || item.mode !== owner.mode || ![1,2].includes(scale)) {
    throw new Error("保存する画像とサイズを確認してください。");
  }
  const data = await owner.finish(item.url,scale);
  if (!data.ticket || data.width !== item.width * scale || data.height !== item.height * scale) {
    throw new Error("保存する画像の大きさを確認できませんでした。");
  }
  return data;
}

// 保存の確認番号はタブにつき1件。確認から保存までを1枚ずつ済ませる。
async function saveCandidates(batch, owner, scale, progress) {
  if (batch.closed || batch.active || batch.mode !== owner.mode || batch.saving) return;
  const queue = batch.rows.filter(row => row.checked && row.state === "done" && row.item?.mode === batch.mode);
  if (!queue.length) return;
  batch.saving = true;
  const failures = [];
  let saved = 0;
  try {
    for (const [index,row] of queue.entries()) {
      if (batch.closed) return;
      progress(index + 1,queue.length);
      try {
        const {ticket} = await prepareFinish(owner,row.item,scale);
        if (batch.closed) return;
        await owner.finish(row.item.url,scale,ticket);
        if (batch.closed) return;
        row.checked = false;
        row.savedScale = scale;
        saved++;
      } catch (error) {
        if (batch.closed) return;
        failures.push({number:batch.rows.indexOf(row) + 1, reason:error.message});
      }
    }
    return {saved,failures};
  } finally {
    batch.saving = false;
  }
}

function createBatchSave({owner, busy, start, end}) {
  const $ = id => document.getElementById(id);
  let batch = null;
  let scale = 1;
  const bars = ["batch","compare"].map(prefix => {
    const bar = $(prefix + "-save-bar");
    bar.append($("save-controls").content.cloneNode(true));
    const all = bar.querySelector("input");
    const size = bar.querySelector("select");
    const button = bar.querySelector("button");
    button.id = prefix + "-save";
    all.onchange = () => {
      for (const row of batch.rows) row.checked = row.state === "done" && all.checked;
      message();
      render();
    };
    size.onchange = () => {
      scale = Number(size.value);
      message();
      render();
    };
    button.onclick = save;
    return {bar, all, size, button, info:bar.querySelector(".save-message")};
  });

  function message(text = "", error = false) {
    for (const {info} of bars) {
      info.textContent = text;
      info.classList.toggle("problem",error);
    }
  }

  function checkbox(number) {
    const row = batch.rows[number - 1];
    const label = document.createElement("label");
    label.className = "save-choice";
    const input = document.createElement("input");
    input.type = "checkbox";
    input.autocomplete = "off";
    input.dataset.candidate = number;
    input.setAttribute("aria-label","候補 " + number + " を保存");
    input.onchange = () => {
      row.checked = input.checked;
      message();
      render();
    };
    label.append(input,document.createElement("span"));
    paint(input,row);
    return label;
  }

  function paint(input,row) {
    input.disabled = busy() || row.state !== "done";
    input.checked = row.checked;
    const label = input.parentElement;
    label.classList.toggle("saved",!!row.savedScale);
    label.title = row.savedScale ? (row.savedScale === 1 ? "原寸" : "縦横2倍") + "で保存済み。再度選ぶと別名で保存します。" :
      "この候補を完成品フォルダに保存する対象に含めます。";
    label.lastElementChild.textContent = row.savedScale && !row.checked ? "保存済み" : "保存";
  }

  function render() {
    const done = batch?.rows.filter(row => row.state === "done") || [];
    const count = done.filter(row => row.checked).length;
    for (const {bar, all, size, button} of bars) {
      bar.hidden = !done.length;
      all.indeterminate = count > 0 && count < done.length;
      all.checked = count > 0 && count === done.length;
      all.disabled = size.disabled = busy();
      size.value = String(scale);
      button.disabled = busy() || !count;
      button.textContent = batch?.saving ? "保存中…" : count ? count + "枚を保存" : "完成品に保存";
    }
    if (!batch) return;
    for (const input of document.querySelectorAll(".save-choice input")) {
      paint(input,batch.rows[Number(input.dataset.candidate) - 1]);
    }
    for (const button of document.querySelectorAll("#compare-grid .compare-use")) button.disabled = busy();
  }

  function reset(group) {
    batch = group;
    scale = 1;
    message();
    render();
  }

  async function save() {
    const group = batch;
    const session = owner();
    if (busy() || !group || group.mode !== session?.mode || !group.rows.some(row => row.checked)) return;
    start();
    try {
      const result = await saveCandidates(group,session,scale,(n,total) => {
        message(n + " / " + total + " 枚目を保存中…");
        render();
      });
      if (group !== batch || !result) return;
      const {saved,failures} = result;
      const path = "output/finished/" + group.mode + "/";
      if (failures.length) {
        const numbers = failures.map(f => f.number).join("・");
        message(saved + "枚保存　候補 " + numbers + " は保存を確認できません。" +
          failures[0].reason + "　再試行前に " + path + " を確認してください。",true);
      } else {
        message(saved + "枚を保存しました　" + path);
      }
    } finally {
      if (group === batch) end();
    }
  }
  // 1枚だけをプレビューから保存したときも、同じ候補のチェックだけを外す。
  function savedSingle(item, scale) {
    const row = batch?.rows.find(row => row.item === item);
    if (!row) return;
    row.checked = false;
    row.savedScale = scale;
    message();
    render();
  }

  return {reset,checkbox,render,busy,savedSingle};
}

function createFinishPanel({current, owner, busy, savedSingle}) {
  const $ = id => document.getElementById(id);
  const button = $("finish-open");
  const dialog = $("finish-dialog");
  const submit = $("finish-save");
  const scale = $("finish-scale");
  const stage = $("finish-stage");
  const status = $("finish-status");
  let request = null;

  function eligible() {
    const item = current();
    return !!item?.image && !item.original && !busy() && !$("download").hidden &&
      item.mode === owner()?.mode;
  }

  function close() {
    request = null;
    if (dialog.open) dialog.close();
    stage.replaceChildren();
    status.replaceChildren();
    stage.classList.remove("actual");
    scale.value = "1";
    $("finish-zoom").textContent = "等倍で見る";
    $("finish-size").textContent = "";
    submit.hidden = false;
    submit.disabled = true;
    scale.disabled = false;
    $("finish-close").disabled = false;
  }

  function update() {
    button.hidden = !eligible();
    if (dialog.open && (button.hidden || request?.item !== current())) close();
  }

  function valid(target) {
    return request === target && target.item === current() && target.owner === owner() &&
      dialog.open && eligible();
  }

  async function prepare() {
    const target = {item:current(), owner:owner(), factor:Number(scale.value)};
    request = target;
    submit.disabled = true;
    stage.replaceChildren();
    status.textContent = "仕上がりを確認中…";
    $("finish-size").textContent = "";
    try {
      const data = await prepareFinish(target.owner,target.item,target.factor);
      if (!valid(target)) return;
      const image = new Image();
      image.alt = "完成品として保存する画像";
      image.src = data.scale === 1 ? target.item.image.src : "data:image/png;base64," + data.preview;
      await image.decode();
      if (!valid(target)) return;
      if (image.naturalWidth !== data.width || image.naturalHeight !== data.height) {
        throw new Error("保存する画像の大きさを確認できませんでした。");
      }
      stage.append(image);
      $("finish-size").textContent = data.width + " × " + data.height;
      status.textContent = "output/finished/" + data.mode + "/ に別名のPNGを保存します。";
      target.ticket = data.ticket;
      submit.disabled = false;
    } catch (error) {
      if (valid(target)) status.textContent = error.message;
    }
  }

  button.onclick = () => {
    if (!eligible() || document.hidden || document.querySelector("dialog[open]")) return;
    close();
    dialog.showModal();
    prepare();
  };
  $("finish-zoom").onclick = () => {
    $("finish-zoom").textContent = stage.classList.toggle("actual") ? "全体を見る" : "等倍で見る";
  };
  scale.onchange = prepare;
  submit.onclick = async () => {
    const target = request;
    if (submit.disabled || !target?.ticket || !valid(target)) return update();
    submit.disabled = scale.disabled = $("finish-close").disabled = true;
    status.textContent = "保存中…";
    try {
      const data = await target.owner.finish(target.item.url, target.factor, target.ticket);
      if (!valid(target)) return;
      submit.hidden = true;
      status.textContent = "保存しました。output/" + data.saved;
      savedSingle(target.item,target.factor);
    } catch (error) {
      if (valid(target)) {
        status.textContent = error.message + "　もう一度開いて確認してください。";
        scale.disabled = false;
      }
    } finally {
      if (request === target) $("finish-close").disabled = false;
    }
  };
  $("finish-close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); if (!$("finish-close").disabled) close(); };
  return {update,close};
}

if (typeof module !== "undefined") module.exports = {saveCandidates};
