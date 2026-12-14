"use strict";

function createWorksPanel(library, {accepted, current, live, select}) {
  const $ = id => document.getElementById(id);
  const dialog = $("works-dialog");
  const list = $("works-list");
  const filters = $("works-filters").querySelectorAll("button");
  const sourceInput = $("works-source");
  const labels = {accepted:"★付き", held:"保留", unmarked:"未分類", source:"原画"};
  const kinds = {base:"原画", trial:"試作", edit:"修正版", legacy:"旧版の記録", external:"外部の原画", sample:"作例"};
  const date = new Intl.DateTimeFormat("ja-JP", {year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
  const limit = 12;
  const files = new Map();
  const thumbs = new Map();
  let owner, controller, loading, pendingFile;
  let records, sorted, numbers, adopted, chosen;
  let filter = "all", page = 0;

  function remember(item, source, group) {
    library.remember(item, source, group);
    if (source?.piece?.kind === "external" && source.file) files.set(source.piece.id, source.file);
  }

  function status(row) {
    return WorkLibrary.status(row, adopted);
  }

  function title(row) {
    return kinds[row.kind] + " " + String(numbers.get(row.id)).padStart(3,"0");
  }

  function error(text = "") {
    $("works-error").hidden = !text;
    $("works-error").textContent = text;
  }

  function cancelLoad() {
    loading?.abort();
    loading = pendingFile = null;
    sourceInput.value = "";
    $("works-use").disabled = $("works-original").disabled = false;
    error();
  }

  function close() {
    cancelLoad();
    controller?.abort();
    for (const thumb of thumbs.values()) {
      if (thumb.url) URL.revokeObjectURL(thumb.url);
    }
    thumbs.clear();
    dialog.close();
    for (const id of ["works-list","works-picture","works-related","works-name","works-status",
      "works-note","works-empty","works-count","works-info"]) $(id).replaceChildren();
    owner = controller = records = sorted = numbers = adopted = chosen = null;
  }

  function clear() {
    close();
    files.clear();
  }

  async function sampleFile(row, signal) {
    const url = WorkLibrary.samples[row.sample];
    const response = await fetch(url, {signal, cache:"no-store", redirect:"error"});
    if (!response.ok || response.headers.get("Content-Type") !== "image/png") throw new Error("作例を確認できません。");
    const bytes = await response.arrayBuffer();
    if (await studioPngHash(bytes) !== row.hash) throw new Error("作例が修正時の原画と一致しません。");
    return new File([bytes],url.slice(1),{type:"image/png"});
  }

  // 縮小画像はこのダイアログ内だけで利用する。表示用の直近100件には含めない。
  function thumbnail(row, target) {
    if (row.kind === "external") {
      target.textContent = "外部PNG";
      return;
    }
    const signal = controller.signal;
    if (!thumbs.has(row.id)) {
      const thumb = {};
      const src = live(row.id)?.image?.src;
      const load = () => row.kind === "sample" ? sampleFile(row, signal) : owner.lookup(row, true, signal);
      thumb.ready = src ? Promise.resolve(src) : load().then(blob => {
        if (signal.aborted) return;
        thumb.url = URL.createObjectURL(blob);
        return thumb.url;
      }).catch(() => null);
      thumbs.set(row.id, thumb);
    }
    target.textContent = "読込中…";
    thumbs.get(row.id).ready.then(src => {
      if (signal.aborted || !target.isConnected) return;
      if (!src) {
        target.textContent = "PNGを確認できません";
        return;
      }
      const image = new Image();
      image.alt = "";
      image.src = src;
      target.replaceChildren(image);
    });
  }

  function root() {
    return WorkLibrary.lineage(records, chosen)?.[0];
  }

  function navigate(row) {
    filter = "all";
    render(row.id);
  }

  function detail(row) {
    cancelLoad();
    chosen = row;
    $("works-detail").hidden = !row;
    $("works-related").replaceChildren();
    $("works-picture").replaceChildren();
    if (!row) return;
    const state = status(row);
    $("works-name").textContent = title(row);
    $("works-status").textContent = labels[state];
    $("works-status").dataset.state = state;
    const picture = document.createElement("div");
    $("works-picture").append(picture);
    thumbnail(row, picture);
    $("works-hold").hidden = state === "accepted" || state === "source";
    $("works-hold").setAttribute("aria-pressed", String(row.held));
    $("works-hold").textContent = row.held ? "保留を解除" : "保留にする";
    const parent = records.get(row.parent);
    const original = root();
    $("works-original").hidden = !original || original === row;
    $("works-parent").hidden = !parent || parent.group !== row.group || row === parent;
    $("works-links").hidden = $("works-original").hidden && $("works-parent").hidden;
    let note = row.created ? date.format(row.created) : "以前の星付きの作品です。修正元の記録はありません。";
    if (!original) note += "　原画の記録が見つかりません。";
    if (original?.kind === "external" && !files.has(original.id)) note += "　原画を開くには元のPNGを選び直してください。";
    $("works-note").textContent = note;

    const family = sorted.filter(item => item.group === row.group);
    $("works-family").hidden = family.length < 2;
    for (const item of family) {
      const button = document.createElement("button");
      button.type = "button";
      const from = records.get(item.parent);
      const link = from && from.group === row.group ? title(from) + " → " : "";
      button.textContent = link + title(item) + "　" + labels[status(item)];
      button.disabled = item.id === row.id;
      button.onclick = () => navigate(item);
      $("works-related").append(button);
    }
    $("works-detail").scrollTop = 0;
  }

  function render(preferred) {
    ({records, versions:adopted} = library.read(accepted()));
    sorted = [...records.values()].sort((a,b) => b.created - a.created);
    numbers = new Map(sorted.map((row,i) => [row.id,sorted.length-i]));
    const rows = sorted.filter(row => filter === "all" || status(row) === filter);
    const index = rows.findIndex(row => row.id === preferred);
    const last = Math.max(0,Math.ceil(rows.length / limit) - 1);
    page = index >= 0 ? Math.floor(index / limit) : Math.min(page,last);
    const start = page * limit;
    const visible = rows.slice(start, start + limit);
    for (const button of filters) button.setAttribute("aria-pressed", String(filter === button.value));
    list.replaceChildren();
    $("works-empty").hidden = rows.length > 0;
    $("works-empty").textContent = filter === "all" ? "このブラウザーで記録した一般向けの作品はまだありません。" :
      labels[filter] + "の作品はありません。";
    $("works-count").textContent = (rows.length ? (start+1) + "〜" + (start+visible.length) + " / " : "") + rows.length + "件";
    $("works-prev").disabled = !page;
    $("works-next").disabled = page === last;
    $("works-info").textContent = library.unavailable ? "ブラウザーに保存できない記録があります。このページを閉じると失われます。" :
      "このブラウザーの記録です。完成品フォルダに保存するにはプレビューで開いて「この1枚を保存」を押します。";
    const selected = index >= 0 ? rows[index] : visible[0];
    for (const row of visible) {
      const button = document.createElement("button");
      button.type = "button";
      const thumb = document.createElement("span");
      thumb.className = "works-thumb";
      const caption = document.createElement("span");
      caption.className = "works-caption";
      const badge = document.createElement("span");
      badge.dataset.state = status(row);
      badge.textContent = labels[status(row)];
      caption.append(title(row),badge);
      button.append(thumb,caption);
      button.setAttribute("aria-pressed", String(row === selected));
      button.onclick = () => {
        for (const child of list.children) child.setAttribute("aria-pressed",String(child === button));
        detail(row);
      };
      list.append(button);
      thumbnail(row,thumb);
    }
    detail(selected);
    list.parentElement.scrollTop = 0;
    list.querySelector('[aria-pressed="true"]')?.scrollIntoView({block:"nearest"});
  }

  // 外部PNGを複製して保存せず、選び直したファイルの全バイトを照合する。
  async function originalImage(session, row, file, signal) {
    if (row.kind === "sample") file = await sampleFile(row,signal);
    const item = await readStudioPng(file, session);
    if (item.fileHash !== row.hash) {
      session.discard(item.image);
      throw new Error("選んだPNGが元の原画と一致しません。");
    }
    return {...item, piece:row, restored:true};
  }

  async function use(row, file = files.get(row.id)) {
    if (!dialog.open || loading) return;
    const existing = live(row.id);
    if (existing?.image) {
      close();
      select(existing);
      return;
    }
    if (row.kind === "external" && !file) {
      pendingFile = row;
      sourceInput.click();
      return;
    }
    const session = owner;
    loading = new AbortController();
    const {signal} = loading;
    $("works-use").disabled = $("works-original").disabled = true;
    error();
    try {
      const item = WorkLibrary.isSource(row) ? await originalImage(session, row, file, signal) :
        await session.lookup(row, false, signal);
      if (signal.aborted) return session.discard(item.image);
      if (file) files.set(row.id,file);
      close();
      select(item);
    } catch (problem) {
      if (signal.aborted) return;
      if (row.kind === "external") files.delete(row.id);
      cancelLoad();
      error(problem instanceof TypeError ? "作品を取得できません。接続を確認してもう一度お試しください。" : problem.message);
    }
  }

  sourceInput.oncancel = () => { pendingFile = null; };
  sourceInput.onchange = async () => {
    const file = sourceInput.files[0];
    const row = pendingFile;
    sourceInput.value = "";
    if (!file || !row || !dialog.open) return;
    const confirmed = await confirmStudioPng("general", true);
    if (pendingFile !== row) return;
    pendingFile = null;
    if (confirmed) await use(row, file);
  };
  $("works-use").onclick = () => use(chosen);
  $("works-original").onclick = () => use(root());
  $("works-parent").onclick = () => navigate(records.get(chosen.parent));
  $("works-hold").onclick = () => {
    library.save({...chosen, held:!chosen.held});
    render(chosen.id);
  };
  $("works-prev").onclick = () => { page--; render(); };
  $("works-next").onclick = () => { page++; render(); };
  for (const button of filters) {
    button.onclick = () => { filter = button.value; page = 0; render(chosen?.id); };
  }
  $("works-close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  window.addEventListener("storage", event => {
    if (dialog.open && (!event.key || event.key.startsWith(WorkLibrary.prefix) || event.key.startsWith(WorkMeter.prefix))) {
      // 別タブの更新で開きかけの作品や選択中のファイルを取り消さない。
      queueMicrotask(() => { if (dialog.open && !loading && !pendingFile) render(chosen?.id); });
    }
  });
  function open(session) {
    if (session?.mode !== "general" || dialog.open) return;
    owner = session;
    controller = new AbortController();
    filter = "all";
    page = 0;
    dialog.showModal();
    render(current()?.piece?.id);
  }
  return {remember, open, clear};
}
