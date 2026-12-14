"use strict";

const adultMarks = new Map([["none", "未分類"], ["hold", "保留"], ["accepted", "★付き"]]);

// 1タブで成人向けを選んでいる間だけ使う。画像本体や入力、マスクは保持しない。
class AdultHistory {
  #entries = [];
  #number = 0;

  #find(number) {
    return this.#entries.find(entry => entry.item.number === number);
  }

  remember(item, source) {
    if (item?.mode !== "adult" || item.original || item.imported || item.error || typeof item.url !== "string"
        || !/^\/image\/[a-f0-9]{32}$/.test(item.url)) return null;
    // 表示時に使う応答の項目だけをコピーし、後から加わる画像や編集内容と切り離す。
    const {mode, url, filename, width, height, seconds, seed, model, steps, quality_tags, handLabel, denoise} = item;
    const number = ++this.#number;
    // 画像同士は番号だけで結ぶ。古い原画が一覧から外れても、修正版から保持し続けない。
    const edited = Number.isFinite(denoise);
    const parent = edited && !source?.imported && source?.mode === "adult" ? this.#find(source.number) : null;
    this.#entries.unshift({
      item:{number, mode, url, filename, width, height, seconds, seed, model, steps,
        quality_tags, handLabel, denoise},
      mark:"none", parent:parent?.item.number, root:edited ? parent?.root : number,
      external:edited && !!(source?.imported || parent?.external)
    });
    if (this.#entries.length > 100) this.#entries.pop();
    return number;
  }

  // 一覧に渡す情報は番号と種類に限定する。
  list(filter = "all") {
    return this.#entries.filter(entry => filter === "all" || entry.mark === filter)
      .map(({item:{number, denoise}}) => ({number, kind:Number.isFinite(denoise) ? "修正" : "生成"}));
  }

  mark(number, value) {
    const entry = this.#find(number);
    if (!entry || !adultMarks.has(value)) return false;
    entry.mark = value;
    return true;
  }

  // 一覧の選択欄には表示に必要な番号と印だけを返す。
  related(number) {
    const entry = this.#find(number);
    if (!entry) return null;
    const link = row => row ? {number:row.item.number, mark:row.mark} : null;
    return {
      ...link(entry), external:entry.external,
      parent:link(this.#find(entry.parent)), root:link(this.#find(entry.root)),
      children:this.#entries.filter(child => child.parent === number).map(link)
    };
  }

  select(number) {
    const item = this.#find(number)?.item;
    return item ? {...item, original:false, image:null, edit:null} : null;
  }
}

function createAdultPanel({beforeOpen, currentNumber, select, chooseModel}) {
  const $ = id => document.getElementById(id);
  const panel = $("adult-panel");
  const historyButton = $("adult-history");
  const guideButton = $("adult-guide");
  const list = $("adult-list-dialog");
  const guide = $("adult-guide-dialog");
  const items = $("adult-items");
  const empty = $("adult-no-items");
  const marks = $("adult-mark");
  const filters = $("adult-filters").querySelectorAll("button");
  const family = $("adult-family");
  let history = null;
  let visibleNumber = null;

  // 印は、このタブで生成・修正したプレビュー中の画像だけに付ける。
  function preview(item) {
    const info = item?.image && item.mode === "adult" && history?.related(item.number);
    visibleNumber = info?.number ?? null;
    $("adult-mark-control").hidden = !info;
    marks.value = info?.mark ?? "none";
  }

  marks.onchange = () => {
    if (!history || document.hidden || marks.disabled || visibleNumber == null || visibleNumber !== currentNumber()) return;
    history.mark(visibleNumber, marks.value);
  };

  function close() {
    list.close();
    guide.close();
    items.replaceChildren();
    empty.hidden = true;
    empty.textContent = "";
    family.replaceChildren();
    family.hidden = true;
    for (const button of filters) button.setAttribute("aria-pressed", String(button.value === "all"));
  }

  function mode(adult) {
    close();
    history = adult ? new AdultHistory() : null;
    preview(null);
    panel.hidden = !adult;
  }

  function update(busy, available) {
    historyButton.disabled = guideButton.disabled = marks.disabled = busy;
    for (const key of ["four", "int8"]) {
      const button = $("choose-" + key);
      button.disabled = busy || !available(key);
      button.title = button.disabled ? "現在は選択できません" : "";
    }
  }

  for (const dialog of [guide, list]) {
    dialog.oncancel = event => { event.preventDefault(); close(); };
  }
  $("adult-close").onclick = $("adult-guide-close").onclick = close;

  guideButton.onclick = () => {
    if (!history || !beforeOpen()) return;
    guide.showModal();
    guide.scrollTop = 0;
  };
  for (const key of ["four", "int8"]) {
    $("choose-" + key).onclick = () => {
      if (!history || !guide.open || document.hidden) return;
      close();
      chooseModel(key);
    };
  }

  const format = number => String(number).padStart(3, "0");

  function choose(number) {
    if (!list.open || !history || document.hidden) return;
    const entry = history.select(number);
    close();
    if (entry) select(entry);
  }

  function renderFamily() {
    const info = history.related(currentNumber());
    family.replaceChildren();
    family.hidden = !info;
    if (!info) return;
    const title = document.createElement("strong");
    title.textContent = "選択中 " + format(info.number) + "　" + adultMarks.get(info.mark);
    family.append(title);
    const links = document.createElement("div");
    function addLink(label, target) {
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = label + " " + format(target.number) +
        (target.mark !== "none" ? "・" + adultMarks.get(target.mark) : "");
      button.onclick = () => choose(target.number);
      links.append(button);
    }
    if (info.root && info.number !== info.root.number) addLink("原画に戻る", info.root);
    if (info.parent && info.parent.number !== info.root?.number) addLink("修正前", info.parent);
    for (const child of info.children) addLink("修正版", child);
    if (links.childElementCount) family.append(links);
    if (!info.root) {
      const note = document.createElement("p");
      note.className = "adult-note";
      note.textContent = (info.external ? "原画は外部のPNGです。" : "原画は一覧の範囲外です。") +
        "「PNGを開く」で選び直してください。";
      family.append(note);
    }
  }

  function renderList(filter) {
    for (const button of filters) button.setAttribute("aria-pressed", String(button.value === filter));
    const entries = history.list(filter);
    empty.hidden = entries.length > 0;
    empty.textContent = filter === "all" ? "このタブで保存した画像はまだありません。" :
      adultMarks.get(filter) + "の画像はありません。";
    items.replaceChildren();
    for (const {number, kind} of entries) {
      const button = document.createElement("button");
      button.type = "button";
      const label = document.createElement("strong");
      label.textContent = format(number);
      button.append(label, " " + kind);
      if (number === currentNumber()) button.setAttribute("aria-current","true");
      button.onclick = () => choose(number);
      items.append(button);
    }
  }

  for (const button of filters) {
    button.onclick = () => {
      if (list.open && history && !document.hidden) renderList(button.value);
    };
  }

  historyButton.onclick = () => {
    if (!history || !beforeOpen()) return;
    renderFamily();
    renderList("all");
    list.showModal();
    list.scrollTop = 0;
  };

  return {mode, update, preview, close, remember:(item, source) => history?.remember(item, source)};
}

if (typeof module !== "undefined") module.exports = AdultHistory;
