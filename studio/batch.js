"use strict";

// 空欄の乱数は入力の検査中には決めず、新しい組を作るときに全枚分を確定する。
function candidateSeeds(count, text) {
  if (!Number.isInteger(count) || count < 2 || count > 8) throw new Error("候補は2〜8枚で指定してください。");
  if (!text.trim()) return null;
  const parts = text.split(/[,、，]/).map(value => value.trim());
  if (parts.some(value => !/^[0-9]{1,10}$/.test(value) || Number(value) >= 2**32)) {
    throw new Error("シード値は0〜4294967295の整数で指定してください。");
  }
  if (parts.length === 1) {
    const first = Number(parts[0]);
    if (first + count > 2**32) throw new Error("連番の最初は " + (2**32 - count) + " 以下にしてください。");
    return Array.from({length:count}, (_, i) => first + i);
  }
  if (parts.length !== count) throw new Error(count + "枚分のシード値をカンマで区切るか、連番の先頭だけを入力してください。");
  const seeds = parts.map(Number);
  if (new Set(seeds).size !== count) throw new Error("同じシード値が重複しています。別の値を指定してください。");
  return seeds;
}

function randomSeeds(count) {
  const seeds = new Set();
  const value = new Uint32Array(1);
  while (seeds.size < count) seeds.add(crypto.getRandomValues(value)[0]);
  return [...seeds];
}

class CandidateBatch {
  constructor(settings, count, text) {
    if (!["general", "adult"].includes(settings.mode)) throw new Error("生成区分を選び直してください。");
    // 全件保存後に再送用の設定を手放しても、比較で区分を照合できるようにする。
    this.mode = settings.mode;
    const initial = {...settings};
    // 画面側で選び直しても、停止後の続行と再試行は最初の順序と強度で行う。
    if (settings.loras) initial.loras = Object.freeze(settings.loras.map(item => Object.freeze({...item})));
    this.settings = Object.freeze(initial);
    const seeds = candidateSeeds(count, text) ?? randomSeeds(count);
    this.rows = seeds.map(seed => ({seed, state:"pending", item:null, error:"", checked:false, savedScale:null}));
    this.saving = false;
    this.invalidSettings = false;
    this.active = false;
    this.stopping = false;
    this.closed = false;
  }

  get completed() {
    return this.rows.filter(row => row.state === "done").map(row => row.item);
  }

  stop() {
    if (this.active) this.stopping = true;
  }

  close() {
    this.closed = true;
    this.settings = null;
    this.rows = [];
  }

  async run(target, generate, reload, changed) {
    if (this.active || this.saving || this.closed || this.invalidSettings || !["pending","failed"].includes(target)) return;
    // 再試行中にまた失敗しても、同じ操作で同じ候補を二度送らない。
    const queue = this.rows.filter(row => row.state === target);
    this.active = true;
    this.stopping = false;
    try {
      for (const row of queue) {
        if (this.stopping || this.closed) break;
        row.state = "running";
        row.error = "";
        changed(row);
        try {
          if (row.item) {
            // サーバーで保存が済み、画像の取得だけに失敗した場合。
            await reload(row.item);
          } else {
            const input = {...this.settings, seed:row.seed};
            await generate(input, data => {
              for (const key of ["mode","seed","model","steps","width","height","quality_tags","hand_guide"]) {
                if (data[key] !== input[key]) throw new Error("保存した候補と指定した条件が一致しません。");
              }
              const expected = input.loras ?? [];
              const actual = data.loras ?? [];
              if (!Array.isArray(actual) || actual.length !== expected.length ||
                  expected.some(({id,strength},i) => id !== actual[i]?.id || strength !== actual[i]?.strength)) {
                throw new Error("保存した候補のLoRAの順序または強度が指定と一致しません。");
              }
              row.item = data;
            });
          }
          if (this.closed) break;
          row.state = "done";
        } catch (problem) {
          if (this.closed) break;
          // GPU待機の取消は、未生成と再試行のどちらから始めたかを保つ。
          row.state = problem.cancelledWait ? target : "failed";
          row.error = problem.message;
          if (problem.invalidSettings) {
            this.invalidSettings = true;
            this.settings = null;
            this.stop();
          }
          if (problem.cancelledWait || problem.stopBatch) this.stop();
        }
        changed(row);
      }
    } finally {
      this.active = false;
      this.stopping = false;
      // すべて保存できたら、再送のために控えた本文や設定は手放す。
      if (this.rows.every(row => row.item)) this.settings = null;
    }
  }
}

function createBatchPanel(select, save) {
  const $ = id => document.getElementById(id);
  const list = $("batch-list");
  const panel = $("batch-panel");
  const stop = $("batch-stop");
  const retry = $("batch-retry");
  const resume = $("batch-resume");
  const close = $("batch-close");
  const compare = $("batch-compare");
  const review = createCandidateReview(select);
  const status = $("batch-status");
  const error = $("batch-error");
  const labels = {pending:"未生成", running:"生成中", failed:"失敗", done:"完了"};
  let buttons = [];

  function show(batch) {
    review.reset(batch);
    panel.hidden = !batch;
    status.textContent = error.textContent = "";
    stop.hidden = retry.hidden = resume.hidden = close.hidden = compare.hidden = true;
    buttons = (batch?.rows || []).map((row, index) => {
      const button = document.createElement("button");
      button.type = "button";
      const number = document.createElement("span");
      number.className = "batch-number";
      number.textContent = index + 1;
      const state = document.createElement("span");
      state.className = "batch-state";
      const seed = document.createElement("span");
      seed.textContent = row.seed;
      button.append(state, seed, number);
      button.onclick = () => select(row.item);
      return button;
    });
    list.replaceChildren(...buttons);
    save.reset(batch);
    list.append(...buttons.map((_,i) => save.checkbox(i+1)));
    list.scrollLeft = 0;
  }

  function render(batch, shown, busy, available) {
    if (!batch) return;
    const counts = {pending:0, done:0, failed:0, running:0};
    let progress = "";
    const problems = new Map();
    batch.rows.forEach((row, i) => {
      const {state, item} = row;
      const button = buttons[i];
      counts[state]++;
      const label = item && state === "running" ? "再取得中" : labels[state];
      if (state === "running") progress = (i + 1) + "枚目を" + label + "　";
      if (state === "failed") {
        const text = item ? "保存済み。再試行では画像を再取得します。" + row.error : row.error;
        if (!problems.has(text)) problems.set(text, []);
        problems.get(text).push(i + 1);
      }
      if (state !== button.dataset.state) {
        if (state === "done") {
          const thumb = new Image();
          thumb.alt = "";
          thumb.src = item.image.src;
          button.firstChild.replaceWith(thumb);
        } else button.firstChild.textContent = label;
        button.dataset.state = state;
        button.title = "候補 " + (i + 1) + "、シード " + row.seed + "、" + label;
        button.setAttribute("aria-label", button.title);
      }
      button.disabled = busy || state !== "done";
      button.setAttribute("aria-pressed", String(state === "done" && item === shown));
    });
    status.textContent = progress + "候補 " + counts.done + " / " + buttons.length + "枚 完了" +
      (counts.failed ? "　失敗 " + counts.failed + "枚" : "") +
      (!batch.active && counts.pending ? "　未生成 " + counts.pending + "枚" : "");
    error.hidden = !problems.size;
    error.textContent = [...problems].map(([text, numbers]) => "候補 " + numbers.join("・") + "　" + text).join("　");
    stop.hidden = !batch.active;
    stop.disabled = batch.stopping;
    stop.textContent = batch.stopping ? "この1枚で停止します" : "この1枚で停止";
    resume.hidden = batch.active || batch.invalidSettings || !counts.pending;
    retry.hidden = batch.active || batch.invalidSettings || !counts.failed;
    resume.disabled = retry.disabled = busy || !available;
    close.hidden = batch.active || (!batch.invalidSettings && counts.done !== buttons.length);
    close.disabled = busy;
    compare.hidden = counts.done < 2;
    compare.disabled = busy || batch.active;
    review.update(counts.done, busy || batch.active);
    save.render();
  }
  return {show, render};
}

if (typeof module !== "undefined") module.exports = {candidateSeeds, CandidateBatch};
