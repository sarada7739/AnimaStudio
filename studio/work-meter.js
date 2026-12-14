"use strict";

// 一般向けの制作1件を計測する。時刻は画面内だけで使い、保存するのは整数ミリ秒と件数。
const WorkMeter = (() => {
  const fields = ["elapsed", "paused", "firstWait", "retryWait", "editWait", "engine",
    "generations", "edits", "failures", "failureWait"];
  const empty = () => Object.fromEntries(fields.map(key => [key, 0]));
  const waiting = row => row.firstWait + row.retryWait + row.editWait;
  const active = row => row.elapsed - row.paused;
  const validId = id => typeof id === "string" && /^[0-9a-f]{64}$/.test(id);

  class Clock {
    constructor(now = () => performance.now()) {
      this.now = () => Math.round(now());
      this.last = this.now();
      this.values = empty();
      this.pending = null;
      this.manual = false;
      this.hidden = false;
    }
    get paused() {
      // 非表示の間も、実行中の処理の待ち時間は休止と重ねない。
      return !this.pending && (this.manual || this.hidden);
    }
    snapshot() {
      const row = {...this.values};
      const delta = Math.max(0, this.now() - this.last);
      row.elapsed += delta;
      if (this.pending) row[this.pending.key] += delta;
      else if (this.paused) row.paused += delta;
      return row;
    }
    checkpoint() {
      const row = this.snapshot();
      this.last += row.elapsed - this.values.elapsed;
      this.values = row;
    }
    pause(value) {
      if (this.pending) return;
      this.checkpoint();
      this.manual = value;
    }
    visibility(hidden) {
      this.checkpoint();
      this.hidden = hidden;
    }
    begin(edit) {
      if (this.pending) throw new Error("計測中の処理が残っています。");
      this.checkpoint();
      this.manual = false;
      const key = edit ? "editWait" : this.values.generations ? "retryWait" : "firstWait";
      this.values[edit ? "edits" : "generations"]++;
      this.pending = {key, start: this.values.elapsed};
    }
    resumeLoad(key) {
      // 保存済みPNGの再取得は、元の生成の待ち時間に加える。生成や失敗の件数は増やさない。
      if (this.pending || !["firstWait", "retryWait"].includes(key)) throw new Error("再取得の計測対象を確認してください。");
      this.checkpoint();
      this.manual = false;
      this.pending = {key, start:this.values.elapsed, reload:true};
    }
    cancelWait() {
      if (!this.pending || this.pending.reload) return;
      // 実際に待った時間は含め、画像エンジンへの投入前に取り消した分の件数だけを戻す。
      this.checkpoint();
      this.values[this.pending.key === "editWait" ? "edits" : "generations"]--;
      this.pending = null;
    }
    finish(ok, seconds = 0) {
      if (!this.pending) return;
      this.checkpoint();
      const wait = this.values.elapsed - this.pending.start;
      const ms = Number.isFinite(seconds) ? Math.round(seconds * 1000) : 0;
      this.values.engine += Math.min(wait, Math.max(0, ms));
      if (!ok) {
        if (!this.pending.reload) this.values.failures++;
        this.values.failureWait += wait;
      }
      this.pending = null;
    }
  }

  function valid(row) {
    return row && ["accept", "skip", "stop"].includes(row.decision)
      && (row.decision === "accept" ? validId(row.imageId) : row.imageId === null)
      && fields.every(k => Number.isSafeInteger(row[k]) && row[k] >= 0)
      && row.engine <= waiting(row) && row.failureWait <= waiting(row)
      && waiting(row) <= active(row) && row.failures <= row.generations + row.edits;
  }

  function summarize(rows) {
    const result = {...empty(), accept: 0, skip: 0, stop: 0, first: 0, attempts: 0};
    const adopted = new Set();
    for (const row of rows) {
      if (!valid(row) || (row.decision === "accept" && adopted.has(row.imageId))) continue;
      for (const key of fields) result[key] += row[key];
      if (row.generations) result.attempts++;
      if (row.decision === "accept") {
        adopted.add(row.imageId);
        if (row.generations === 1 && !row.edits && !row.failures) result.first++;
      }
      result[row.decision]++;
    }
    result.retries = result.generations - result.attempts;
    result.perImage = result.accept ? active(result) / result.accept : null;
    result.firstRate = result.attempts ? result.first / result.attempts : null;
    return result;
  }

  // 決定ごとに別のキーを使い、複数タブの集計をまとめて上書きしない。
  // 採用に限りPNGのSHA-256をキーにする。同一PNGに別の一時URLが発行されても1件。
  const prefix = "anima.general.work.v1.";
  class Ledger {
    constructor(getStorage = () => localStorage) {
      this.getStorage = getStorage;
      this.memory = new Map();
      this.unavailable = false;
    }
    load() {
      const rows = new Map(this.memory);
      try {
        const storage = this.getStorage();
        for (let i = 0; i < storage.length; i++) {
          const key = storage.key(i);
          if (!key?.startsWith(prefix)) continue;
          try {
            const row = JSON.parse(storage.getItem(key));
            if (valid(row)) rows.set(key, row);
          } catch { /* 破損した1件を飛ばし、他の記録は読み込む。 */ }
        }
      } catch { this.unavailable = true; }
      return rows;
    }
    record(decision, imageId, values) {
      // 制作中の画像オブジェクト、本文、ファイル情報は受け渡さない。
      const row = {decision, imageId: decision === "accept" ? imageId : null};
      for (const key of fields) row[key] = values[key];
      if (!valid(row)) throw new Error("制作時間の記録を確認してください。");
      const key = prefix + (row.imageId || crypto.randomUUID());
      if (this.load().has(key)) return null;
      try {
        this.getStorage().setItem(key, JSON.stringify(row));
      } catch {
        this.unavailable = true;
        this.memory.set(key, row);
      }
      return {key, row};
    }
    remove({key, row}) {
      if (!key.startsWith(prefix)) return false;
      if (this.memory.delete(key)) return true;
      try {
        const storage = this.getStorage();
        if (storage.getItem(key) !== JSON.stringify(row)) return false;
        storage.removeItem(key);
        return true;
      } catch {
        this.unavailable = true;
        return false;
      }
    }
    clear() {
      for (const [key, row] of this.load()) {
        if (!this.remove({key, row})) return false;
      }
      return true;
    }
  }
  return {Clock, Ledger, summarize, waiting, active, validId, prefix};
})();

if (typeof module !== "undefined") module.exports = WorkMeter;
