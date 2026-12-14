"use strict";

function createWorkPanel(displayed, busy, receive, remember, choice) {
  const $ = id => document.getElementById(id);
  const {Clock, Ledger, waiting, active, validId, summarize, prefix} = WorkMeter;
  const ledger = new Ledger();
  const panel = $("work-panel");
  const dialog = $("work-dialog");
  const labels = {accept: "★付き", skip: "見送り", stop: "中断"};
  const durations = [
    ["作業時間", active], ["操作・選別", r => active(r) - waiting(r)],
    ["画面待ち", waiting], ["初回生成", r => r.firstWait],
    ["再生成", r => r.retryWait], ["部分修正", r => r.editWait],
    ["うちエンジン処理", r => r.engine], ["うち失敗の待ち", r => r.failureWait],
    ["休止・離席", r => r.paused], ["実経過", r => r.elapsed]
  ];
  const cells = durations.map(([label]) => {
    const row = $("work-times").insertRow();
    const heading = document.createElement("th");
    heading.scope = "row";
    heading.textContent = label;
    row.append(heading);
    return [row.insertCell(), row.insertCell()];
  });
  const seconds = ms => (ms / 1000).toLocaleString("ja-JP", {minimumFractionDigits:2, maximumFractionDigits:2}) + " 秒";
  const rate = n => n == null ? "—" : (n * 100).toLocaleString("ja-JP", {maximumFractionDigits:1}) + "%";
  let current = null;
  let last = null;
  let ticker = null;
  let totals = new Map();
  let warning = "";

  function times(column, values) {
    durations.forEach(([, read], index) => {
      cells[index][column].textContent = values ? seconds(read(values)) : "—";
    });
  }

  function tick() {
    const row = current?.clock.snapshot() ?? last?.entry.row;
    const ms = row ? active(row) : 0;
    $("work-time").textContent = row ? Math.floor(ms / 60000) + "分 " +
      String(Math.floor(ms / 1000) % 60).padStart(2, "0") + "秒" : "";
    if (dialog.open) times(0, row);
  }

  function summary() {
    const sum = summarize(totals.values());
    const count = sum.accept + sum.skip + sum.stop;
    $("sum-per-image").textContent = sum.perImage === null ? "★なし" : seconds(sum.perImage);
    $("sum-rate").textContent = rate(count ? sum.accept / count : null);
    $("sum-first").textContent = rate(sum.firstRate);
    for (const [id, value] of Object.entries({accepted:sum.accept, skipped:sum.skip, stopped:sum.stop,
      retries:sum.retries, edits:sum.edits, failures:sum.failures})) {
      $("sum-" + id).textContent = value.toLocaleString("ja-JP") + (id === "accepted" ? " 枚" : " 回");
    }
    $("work-scope").textContent = current ? "計測中" : last ? "直前の制作" : "今回";
    $("work-caption").textContent = "初回で★ " + sum.first + " / " + sum.attempts +
      " 件　" + (current ? "計測中の制作は決定後に集計します。" : "画面待ちには失敗した試行も含みます。");
    times(1, sum);
    $("work-warning").textContent = warning || (ledger.unavailable ?
      "ブラウザーの保存領域を利用できないため、一部の集計はこのページを閉じると失われます。" : "");
    $("work-warning").hidden = !$("work-warning").textContent;
    $("work-reset").disabled = !count;
  }

  function eligible(item) {
    return !!current && validId(item?.image_id) && !item.original && !!item.image &&
      (current.images.has(item) || current.versions.get(item.piece?.id) === item.image_id);
  }

  function render() {
    if (panel.hidden) return;
    const clock = current?.clock;
    const item = displayed();
    const blocked = busy() || !!clock?.pending;
    const duplicate = validId(item?.image_id) && totals.has(prefix + item.image_id);
    $("work-mark").hidden = !duplicate;
    const paused = clock?.paused;
    $("work-start").hidden = !!clock;
    $("work-undo").hidden = !last;
    for (const id of ["work-pause", "paint-pause"]) {
      $(id).hidden = !clock;
      $(id).disabled = blocked;
      $(id).textContent = paused ? "再開" : "休止";
    }
    for (const id of ["work-accept","work-skip","work-stop"]) {
      $(id).hidden = !clock;
      $(id).disabled = blocked;
    }
    $("work-accept").disabled = blocked || !eligible(item) || duplicate;
    $("work-skip").disabled = blocked || !clock || !(clock.values.generations || clock.values.edits);
    $("work-accept").textContent = duplicate ? "★付き" : "★を付ける";
    const status = clock ? (paused ? "休止中" : "制作中") : last ? labels[last.entry.row.decision] + "を記録" : "制作時間";
    $("work-status").textContent = status;
    panel.dataset.state = clock ? (paused ? "paused" : "active") : last?.entry.row.decision || "idle";
    let hint;
    if (!clock) {
      hint = last ? "次の生成・部分修正で新しく計測します。" : "生成・部分修正で自動開始。入力前にも開始できます。";
    } else if (paused) {
      hint = "休止中の時間は集計から除きます。";
    } else if (duplicate) {
      hint = "同じ画像にはすでに星が付いています。";
    } else if (!blocked && item && !eligible(item)) {
      hint = "星を付けられるのは今回の制作で生成した画像です。";
    } else {
      const r = clock.values;
      hint = "再生成 " + Math.max(0,r.generations-1) + "回　部分修正 " + r.edits + "回" +
        (r.failures ? "　失敗 " + r.failures + "回" : "");
    }
    $("work-hint").textContent = warning || (ledger.unavailable ? "一部の記録はこのページのみ。集計を確認してください。" : hint);
    if (dialog.open) summary();
    tick();
    if (!clock || paused) {
      clearInterval(ticker);
      ticker = null;
    } else if (!ticker) ticker = setInterval(tick, 500);
  }

  function refresh() {
    if (panel.hidden) return;
    totals = ledger.load();
    if (last && !totals.has(last.entry.key)) last = null;
    render();
  }

  function start() {
    if (panel.hidden) return;
    warning = "";
    if (!current) {
      last = null;
      // 制作に属する画像だけを判定できるようにする。画像そのものは記録しない。
      current = {clock:new Clock(), images:new WeakMap(), id:WorkLibrary.key(), versions:new Map()};
      current.clock.visibility(document.hidden);
    }
    render();
  }

  function decide(decision) {
    if (!current || current.clock.pending) return;
    const item = displayed();
    if (decision === "accept" && !eligible(item)) return;
    current.clock.pause(true);
    const entry = ledger.record(decision, item?.image_id, current.clock.snapshot());
    if (entry) {
      if (decision === "accept") choice(item.image_id, item.piece?.id);
      last = {entry, work:current};
      current = null;
    } else {
      current.clock.pause(false);
    }
    refresh();
  }

  function undo() {
    if (!last || current) return;
    if (ledger.remove(last.entry)) {
      if (last.entry.row.decision === "accept") choice(last.entry.row.imageId, null);
      current = last.work;
      current.clock.visibility(document.hidden);
      current.clock.pause(false);
      last = null;
    } else warning = "集計が変わったため、取り消せませんでした。";
    refresh();
  }

  // 保存後の通信失敗から復帰しても、別の制作の画像を今回の採用対象にはしない。
  async function reload(data) {
    const work = current;
    const key = work?.images.get(data);
    if (!key) return receive(data, true);
    work.clock.resumeLoad(key);
    render();
    let ok = false;
    try {
      await receive(data, true);
      ok = true;
    } finally {
      if (current === work) {
        work.clock.finish(ok);
        render();
      }
    }
  }

  // 1回の生成要求ごとに計測する。強度比較では途中の失敗や採用しない候補も含める。
  async function measure(edit, request, validate, source = null) {
    start();
    const work = current;
    work.clock.begin(edit);
    render();
    let data, ok = false;
    try {
      data = await request();
      if (current !== work) return;
      validate?.(data);
      // 保存成功後にプレビューの取得だけが失敗しても、作品一覧から開き直せる。
      remember(data, source, work.id);
      if (data.piece) work.versions.set(data.piece.id, data.image_id);
      work.images.set(data, work.clock.pending.key);
      await receive(data, edit || !!validate);
      if (current !== work) return;
      ok = true;
      return data;
    } catch (problem) {
      if (problem.cancelledWait && current === work) work.clock.cancelWait();
      throw problem;
    } finally {
      if (current === work) {
        work.clock.finish(ok, data?.seconds);
        render();
      }
    }
  }

  function mode(general) {
    if (current) {
      if ($("gpu-dialog").open) current.clock.cancelWait();
      current.clock.finish(false);
      decide("stop");
    }
    last = null;
    warning = "";
    if (dialog.open) dialog.close();
    panel.hidden = !general;
    $("work-mark").hidden = true;
    $("paint-pause").hidden = true;
    totals.clear();
    if (general) refresh();
    else {
      $("work-time").textContent = $("work-status").textContent = $("work-hint").textContent = "";
      summary();
      times(0,null);
    }
  }

  $("work-start").onclick = start;
  $("work-undo").onclick = undo;
  for (const key of Object.keys(labels)) $("work-" + key).onclick = () => decide(key);
  $("paint-pause").onclick = $("work-pause").onclick = () => {
    if (!current || busy()) return;
    current.clock.pause(!current.clock.manual);
    render();
  };
  function confirmReset(confirm) {
    $("work-confirm").hidden = !confirm;
    $("work-reset").hidden = confirm;
  }
  $("work-reset").onclick = () => { confirmReset(true); $("work-keep").focus(); };
  $("work-keep").onclick = () => { confirmReset(false); $("work-reset").focus(); };
  $("work-clear").onclick = () => {
    const removed = accepted();
    warning = ledger.clear() ? "" : "消去できない記録があります。";
    if (!warning) for (const hash of removed) choice(hash, null);
    confirmReset(false);
    refresh();
    $("work-close").focus();
  };
  $("work-stats").onclick = () => {
    if (panel.hidden) return;
    confirmReset(false);
    dialog.showModal();
    refresh();
  };
  $("work-close").onclick = () => dialog.close();
  window.addEventListener("storage", event => {
    if (event.key === null || event.key.startsWith(prefix)) refresh();
  });
  document.addEventListener("visibilitychange", () => {
    current?.clock.visibility(document.hidden);
    render();
  });
  function accepted() {
    return new Set([...ledger.load().values()].filter(row => row.decision === "accept").map(row => row.imageId));
  }
  return {mode, start, measure, reload, render, accepted};
}
