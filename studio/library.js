"use strict";

// 採用はPNGの照合値ごと、修正元と保留は生成した版ごとに扱う。
class WorkLibrary {
  static prefix = "anima.general.library.v1.";
  static samples = ["/sample.png", "/sample-int8.png", "/sample-aesthetic.png", "/sample-four.png"];
  static key = () => crypto.randomUUID().replaceAll("-", "");
  static digest = value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
  static validKey = value => typeof value === "string" && /^(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(value);

  constructor(storage = () => localStorage) {
    this.storage = storage;
    this.memory = new Map();
    this.choices = new Map();
    this.unavailable = false;
  }

  // 同一PNGを複数回生成した場合も、採用を押した版から正しい修正元に戻る。
  // 印の有無は常に制作集計を参照し、版の対応だけを集計の外に置く。
  choice(hash, id) {
    if (!WorkLibrary.digest(hash)) return;
    const key = WorkLibrary.prefix + "choice." + hash;
    try {
      if (id) this.storage().setItem(key,id);
      else this.storage().removeItem(key);
      this.choices.delete(hash);
    } catch {
      this.choices.set(hash,id);
      this.unavailable = true;
    }
  }

  chosenId(hash) {
    if (this.choices.has(hash)) return this.choices.get(hash);
    try {
      return this.storage().getItem(WorkLibrary.prefix + "choice." + hash);
    } catch { this.unavailable = true; }
  }

  static valid(row) {
    if (!row || !this.validKey(row.id) || !this.validKey(row.group) ||
        !Number.isSafeInteger(row.created) || row.created < 0 || row.created > 8640000000000000 ||
        typeof row.held !== "boolean" || !(row.ref === null || this.digest(row.ref)) ||
        (row.parent !== null && (!this.validKey(row.parent) || row.parent === row.id))) return false;
    if (row.kind === "sample") return Number.isInteger(row.sample) && !!this.samples[row.sample] && this.digest(row.hash);
    return ["base","trial","edit","external","legacy"].includes(row.kind) && this.digest(row.hash);
  }

  save(row) {
    // 入力文章、ファイル名、画像、マスク、セッションのURLは渡さない。
    const {id, group, created, kind, hash, ref, parent, sample, held} = row;
    const record = {id, group, created, kind, hash, ref, parent, sample, held};
    if (!WorkLibrary.valid(record)) return;
    try {
      this.storage().setItem(WorkLibrary.prefix + id, JSON.stringify(record));
      this.memory.delete(id);
    } catch {
      this.unavailable = true;
      this.memory.set(id, record);
    }
  }

  remember(item, source, group) {
    if (item?.mode !== "general" || item.original || !WorkLibrary.digest(item.image_id) ||
        item.piece || (source?.mode && source.mode !== "general")) return;
    if (source && !source.piece && source.original) {
      const sample = WorkLibrary.samples.indexOf(source.url);
      const hash = sample !== -1 ? item.sample_hash : source.fileHash;
      if ((sample !== -1 || source.imported) && WorkLibrary.digest(hash)) {
        source.piece = {
          id:WorkLibrary.key(), group, created:Date.now(), kind:sample !== -1 ? "sample" : "external",
          hash, ref:null, parent:null, sample, held:false
        };
        this.save(source.piece);
      }
    }
    const parent = source?.piece;
    // 旧版で採用だけが記録された作品も、修正したときは親として残す。
    if (parent?.kind === "legacy" && !this.read([]).records.has(parent.id)) this.save(parent);
    const ref = WorkLibrary.digest(item.work_ref) ? item.work_ref : null;
    const row = {
      id:ref || WorkLibrary.key(), group:parent?.group || group, created:Date.now(),
      kind:source ? "edit" : item.model === "four" ? "trial" : "base",
      hash:item.image_id, ref, parent:parent?.id ?? null, held:false
    };
    this.save(row);
    item.piece = row;
  }

  read(accepted) {
    const records = new Map();
    try {
      const storage = this.storage();
      for (let i=0; i<storage.length; i++) {
        const key = storage.key(i);
        if (!key?.startsWith(WorkLibrary.prefix) || key.startsWith(WorkLibrary.prefix + "choice.")) continue;
        try {
          const row = JSON.parse(storage.getItem(key));
          if (WorkLibrary.valid(row) && key === WorkLibrary.prefix + row.id) records.set(row.id, row);
        } catch { /* 読めない記録だけを飛ばす。 */ }
      }
    } catch { this.unavailable = true; }
    for (const [id,row] of this.memory) records.set(id,row);
    const versions = new Set();
    for (const hash of accepted) {
      if (!WorkLibrary.digest(hash)) continue;
      const choice = records.get(this.chosenId(hash));
      if (choice?.hash === hash && !WorkLibrary.isSource(choice)) {
        versions.add(choice.id);
        continue;
      }
      // 後から同じPNGを生成しても旧採用の履歴をその版へ移さない。
      if (!records.has(hash)) {
        records.set(hash, {id:hash, group:hash, created:0, kind:"legacy", hash, ref:null, parent:null, held:false});
      }
      versions.add(hash);
    }
    return {records, versions};
  }

  static isSource(row) {
    return row.kind === "external" || row.kind === "sample";
  }

  static status(row, versions) {
    if (this.isSource(row)) return "source";
    return versions.has(row.id) ? "accepted" : row.held ? "held" : "unmarked";
  }

  static lineage(records, row) {
    const path = [row];
    const seen = new Set([row.id]);
    while (row.parent) {
      const parent = records.get(row.parent);
      if (!parent || parent.group !== row.group || seen.has(parent.id)) return null;
      path.unshift(parent);
      seen.add(parent.id);
      row = parent;
    }
    return row.kind === "edit" ? null : path;
  }
}

if (typeof module !== "undefined") module.exports = WorkLibrary;
