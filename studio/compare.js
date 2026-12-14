"use strict";

// 比較に使う番号は元の組のまま残し、失敗・未生成・取得待ちの候補は飛ばす。
class ComparisonSet {
  constructor(rows, shown, mode = "general") {
    this.entries = [];
    rows.forEach(({item, state}, index) => {
      if (state === "done" && item?.mode === mode && item.image) {
        this.entries.push({number:index + 1, item});
      }
    });
    this.pinned = null;
    this.peer = null;
    // 5〜8枚を2ページに分ける。最後のページも2枚以上で比較できるようにする。
    this.size = this.entries.length > 4 ? Math.ceil(this.entries.length / 2) : 4;
    this.page = this.entries.findIndex(entry => entry.item === shown) >= this.size ? 1 : 0;
  }

  get visible() {
    if (this.pinned) return [this.pinned, this.peer];
    const start = this.page * this.size;
    return this.entries.slice(start, start + this.size);
  }

  get partners() {
    return this.entries.filter(entry => entry !== this.pinned);
  }

  pin(entry) {
    if (!this.visible.includes(entry)) return;
    if (entry === this.pinned) {
      this.pinned = this.peer = null;
      return;
    }
    const index = this.entries.indexOf(entry);
    this.page = index >= this.size ? 1 : 0;
    this.peer = this.pinned || this.entries[(index + 1) % this.entries.length];
    this.pinned = entry;
  }

  step(direction) {
    if (!this.pinned) {
      if (this.entries.length > this.size) this.page = 1 - this.page;
      return;
    }
    const list = this.partners;
    this.peer = list[(list.indexOf(this.peer) + direction + list.length) % list.length];
  }
}

// 元画像の画素座標で中心点を1つ持ち、全枠に同じ変換を適用する。
class CompareViewport {
  constructor(width, height) {
    this.width = width;
    this.height = height;
    this.fitted = true;
  }

  resize(w, h) {
    this.w = w;
    this.h = h;
    this.minimum = Math.min(w / this.width, h / this.height, 1);
    if (this.fitted) this.fit();
    else this.zoom(this.scale);
  }

  fit() {
    this.fitted = true;
    this.scale = this.minimum;
    this.x = this.width / 2;
    this.y = this.height / 2;
  }

  pan(dx, dy) {
    // 画像が枠より小さい軸は中央、はみ出す軸は絵の端まで移動できる。
    const clamp = (center, size, span) => {
      const edge = Math.min(span / this.scale, size) / 2;
      return Math.max(edge, Math.min(size - edge, center));
    };
    this.x = clamp(this.x - dx / this.scale, this.width, this.w);
    this.y = clamp(this.y - dy / this.scale, this.height, this.h);
  }

  zoom(target, dx = 0, dy = 0) {
    const scale = Math.max(this.minimum, Math.min(4, target));
    // ホイールやピンチで指している画素が動かないよう、中心点を補正する。
    const change = 1 / this.scale - 1 / scale;
    this.x += dx * change;
    this.y += dy * change;
    this.scale = scale;
    this.fitted = scale === this.minimum;
    this.pan(0, 0);
  }
}

function createCandidateComparison(select, save) {
  const $ = id => document.getElementById(id);
  const dialog = $("compare-dialog");
  const grid = $("compare-grid");
  const strip = $("compare-strip");
  const points = new Map();
  let group, view, surface;

  function draw() {
    grid.style.setProperty("--compare-transform",
      "scale(" + view.scale + ") translate(" + -view.x + "px, " + -view.y + "px)");
    grid.classList.toggle("magnified", !view.fitted);
    $("compare-scale").textContent = Math.round(view.scale * 100) + "%";
    if ((view.fitted && document.activeElement === $("compare-out")) ||
        (view.scale >= 4 && document.activeElement === $("compare-in"))) {
      $("compare-fit").focus({preventScroll:true});
    }
    $("compare-out").disabled = view.fitted;
    $("compare-in").disabled = view.scale >= 4;
    $("compare-fit").setAttribute("aria-pressed", String(view.fitted));
    $("compare-actual").setAttribute("aria-pressed", String(view.scale === 1));
  }

  function layout() {
    if (!dialog.open || !view) return;
    const rect = grid.querySelector(".compare-view").getBoundingClientRect();
    if (rect.width && rect.height) {
      view.resize(rect.width, rect.height);
      draw();
    }
  }
  const observer = new ResizeObserver(layout);

  function card(entry) {
    const {number, item} = entry;
    const node = $("compare-card").content.firstElementChild.cloneNode(true);
    node.dataset.number = number;
    const name = "候補 " + number;
    const image = node.querySelector("img");
    // 通常のプレビューから画像を移動せず、取得済みの表示用URLを共用する。
    image.src = item.image.src;
    image.alt = name + "、シード " + item.seed;
    node.querySelector(".compare-number").textContent = name;
    node.querySelector(".compare-seed").textContent = "Seed " + item.seed;
    const pin = node.querySelector(".compare-pin");
    pin.before(save.checkbox(number));
    const fixed = entry === group.pinned;
    pin.setAttribute("aria-pressed", String(fixed));
    pin.setAttribute("aria-label", name + (fixed ? "の固定を解除" : "を固定"));
    pin.querySelector("span").textContent = fixed ? "解除" : "固定";
    pin.onclick = () => {
      group.pin(entry);
      render();
      grid.querySelector('[data-number="' + number + '"] .compare-pin').focus({preventScroll:true});
    };
    const use = node.querySelector(".compare-use");
    use.setAttribute("aria-label", name + "をプレビューに開く");
    use.onclick = () => {
      close();
      select(item);
    };
    use.disabled = save.busy();
    return node;
  }

  function updatePartner() {
    releasePointers();
    if (Number(grid.lastElementChild.dataset.number) !== group.peer.number) {
      grid.lastElementChild.replaceWith(card(group.peer));
    }
    for (const button of strip.children) {
      const selected = Number(button.dataset.number) === group.peer.number;
      button.setAttribute("aria-pressed", String(selected));
      if (selected) {
        if (strip.contains(document.activeElement)) button.focus({preventScroll:true});
        button.scrollIntoView({block:"nearest", inline:"nearest"});
      }
    }
    $("compare-status").textContent = "固定 " + group.pinned.number + "　比較相手 " + group.peer.number;
  }

  function partnerButton(entry) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.number = entry.number;
    button.setAttribute("aria-label", "候補 " + entry.number + " と比較");
    const image = new Image();
    image.src = entry.item.image.src;
    image.alt = "";
    button.append(image, String(entry.number));
    button.onclick = () => {
      group.peer = entry;
      updatePartner();
    };
    return button;
  }

  function render() {
    releasePointers();
    observer.disconnect();
    const {pinned, visible, entries, page} = group;
    grid.dataset.count = visible.length;
    grid.replaceChildren(...visible.map(card));
    const navigate = pinned ? entries.length > 2 : entries.length > group.size;
    $("compare-nav").hidden = !navigate;
    $("compare-page").hidden = !!pinned;
    $("compare-page").textContent = (page + 1) + " / 2";
    strip.hidden = !pinned;
    strip.replaceChildren();
    if (pinned) {
      if (navigate) strip.append(...group.partners.map(partnerButton));
      updatePartner();
    } else {
      $("compare-status").textContent = "全" + entries.length + "枚" + (navigate ? "　" + (page + 1) + "ページ目" : "");
    }
    $("compare-help").textContent = pinned && navigate ? "左右キーかサムネイルで比較相手を変更" :
      "拡大・移動は全画像に連動" + (!pinned ? "　「固定」で2枚を比較" : "");
    layout();
    observer.observe(grid.querySelector(".compare-view"));
  }

  function step(direction) {
    if ($("compare-nav").hidden) return;
    const focused = grid.contains(document.activeElement);
    group.step(direction);
    if (group.pinned) updatePartner();
    else render();
    if (focused && !grid.contains(document.activeElement)) {
      grid.lastElementChild.querySelector(".compare-pin").focus({preventScroll:true});
    }
  }

  function zoom(factor) {
    view.zoom(view.scale * factor);
    draw();
  }
  $("compare-in").onclick = () => zoom(1.5);
  $("compare-out").onclick = () => zoom(1 / 1.5);
  $("compare-fit").onclick = () => { view.fit(); draw(); };
  $("compare-actual").onclick = () => { view.zoom(1); draw(); };
  $("compare-prev").onclick = () => step(-1);
  $("compare-next").onclick = () => step(1);
  $("compare-close").onclick = close;
  dialog.onkeydown = event => {
    if (event.isComposing || event.ctrlKey || event.metaKey || event.altKey || event.target.matches("select")) return;
    const arrows = {ArrowLeft:[1,0], ArrowRight:[-1,0], ArrowUp:[0,1], ArrowDown:[0,-1]};
    if (event.shiftKey && Object.hasOwn(arrows, event.key)) {
      const [x,y] = arrows[event.key];
      view.pan(x * 48, y * 48);
      draw();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") step(event.key === "ArrowLeft" ? -1 : 1);
    else if (event.key === "+" || event.key === "=") zoom(1.5);
    else if (event.key === "-") zoom(1 / 1.5);
    else if (event.key === "0") $("compare-fit").click();
    else if (event.key === "1") $("compare-actual").click();
    else return;
    event.preventDefault();
  };

  grid.addEventListener("wheel", event => {
    const target = event.target.closest(".compare-view");
    if (!target || !event.deltaY || event.ctrlKey) return;
    event.preventDefault();
    const rect = target.getBoundingClientRect();
    view.zoom(view.scale * (event.deltaY < 0 ? 1.2 : 1 / 1.2),
      event.clientX - rect.left - rect.width / 2, event.clientY - rect.top - rect.height / 2);
    draw();
  }, {passive:false});

  // 同じ枠での1本指の移動・2本指の拡大を扱い、別の画像からの同時操作を混ぜない。
  function releasePointers() {
    points.clear();
    surface = null;
    grid.classList.remove("dragging");
  }
  grid.onpointerdown = event => {
    const target = event.target.closest(".compare-view");
    if (!target || event.button !== 0 || points.size >= 2 || (surface && surface !== target)) return;
    surface = target;
    points.set(event.pointerId, event);
    surface.setPointerCapture(event.pointerId);
    grid.classList.add("dragging");
  };
  function gesture() {
    const [a, b = a] = points.values();
    return {x:(a.clientX + b.clientX) / 2, y:(a.clientY + b.clientY) / 2,
      distance:Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY)};
  }
  grid.onpointermove = event => {
    if (!points.has(event.pointerId)) return;
    const before = gesture();
    points.set(event.pointerId, event);
    const after = gesture();
    if (before.distance && after.distance) {
      const rect = surface.getBoundingClientRect();
      view.zoom(view.scale * after.distance / before.distance,
        before.x - rect.left - rect.width / 2, before.y - rect.top - rect.height / 2);
    }
    view.pan(after.x - before.x, after.y - before.y);
    draw();
  };
  grid.onpointerup = grid.onpointercancel = grid.onlostpointercapture = event => {
    points.delete(event.pointerId);
    if (!points.size) releasePointers();
  };

  function close() {
    observer.disconnect();
    releasePointers();
    dialog.close();
    grid.replaceChildren();
    strip.replaceChildren();
    grid.style.removeProperty("--compare-transform");
    $("compare-status").textContent = $("compare-help").textContent = $("compare-scale").textContent = "";
    group = view = null;
  }
  dialog.oncancel = event => { event.preventDefault(); close(); };

  function open(batch, shown) {
    const candidates = new ComparisonSet(batch.rows, shown, batch.mode);
    if (candidates.entries.length < 2) return;
    group = candidates;
    const {width, height} = group.entries[0].item;
    view = new CompareViewport(width, height);
    dialog.showModal();
    render();
  }
  return {open, close};
}

if (typeof module !== "undefined") module.exports = {ComparisonSet, CompareViewport};
