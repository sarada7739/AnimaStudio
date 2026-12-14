"use strict";

// LANのHTTP画面ではrandomUUIDがないため、同じ長さの乱数を直接作る。
function studioRandomKey() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,"0")).join("");
}

function studioFetch(path, options) {
  return window.mobileAccess ? window.mobileAccess.fetch(path, options) : fetch(path,options);
}

// 画像そのものは設定の要約に含めない。顔の範囲や強さの取り違えも確認する。
function sameStudioReference(input, summary) {
  if (!input || !summary) return input === undefined && summary === undefined;
  const keys = ["x","y","rx","ry","placement","strength"];
  return typeof input.image === "string" && input.image.startsWith("data:image/png;base64,") &&
    Object.keys(summary).length === keys.length && keys.every(key => Object.hasOwn(summary,key) && input[key] === summary[key]);
}

// 複製したタブや再読み込みで鍵を引き継がない。URLにもブラウザーの保存領域にも書かない。
function createImageSession(mode) {
  const headers = {"X-Studio-Session": studioRandomKey()};
  const controller = new AbortController();
  const {signal} = controller;
  const urls = new Set();
  const recipes = new RecipeMemory();
  const expired = new Set();
  let used = false;

  function stale(url) {
    if (mode !== "general" || !url) return;
    recipes.forget(url);
    expired.add(url);
    if (expired.size > 100) expired.delete(expired.values().next().value);
  }

  function discard(image) {
    if (image && urls.delete(image.src)) URL.revokeObjectURL(image.src);
  }

  function retain(...items) {
    const keep = new Set(items.map(item => item?.image?.src));
    for (const url of urls) {
      if (!keep.has(url)) {
        URL.revokeObjectURL(url);
        urls.delete(url);
      }
    }
  }

  async function decode(blob) {
    signal.throwIfAborted();
    const image = new Image();
    image.src = URL.createObjectURL(blob);
    urls.add(image.src);
    try {
      await image.decode();
      if (!urls.has(image.src)) throw new Error();
      return image;
    } catch {
      discard(image);
      throw new Error("PNGを読み込めませんでした。ファイルを確認してください。");
    }
  }

  async function load(item) {
    if (item.mode !== mode) throw new Error("画像の区分を確認してください。");
    try {
      const response = await studioFetch(item.url, {headers, signal, cache:"no-store", redirect:"error"});
      if (!response.ok || response.headers.get("Content-Type") !== "image/png") throw new Error();
      return await decode(await response.blob());
    } catch {
      throw new Error("画像を表示できません。接続を確認するか、保存したPNGを開き直してください。");
    }
  }

  async function receive(data, checkSize = true) {
    const image = await load(data);
    if (checkSize && (image.naturalWidth !== data.width || image.naturalHeight !== data.height)) {
      discard(image);
      throw new Error("画像の大きさが生成結果と一致しません。");
    }
    data.image = image;
  }

  async function request(path, input, file) {
    if (input.mode !== mode) throw new Error("区分を選び直してください。");
    used = true;
    const body = JSON.stringify(input);
    let response, data;
    for (;;) {
      try {
        response = await studioFetch(path, {
          method:"POST", cache:"no-store", redirect:"error", signal,
          headers:{...headers, "Content-Type":"application/json"}, body
        });
        data = await response.json();
      } catch {
        throw Object.assign(new Error("接続が切れたため結果を受け取れませんでした。再生成の前に保存先を確認してください。"),
          {stopBatch:true});
      }
      if (![409, 503].includes(response.status) || !gpuHeld(data)) break;
      await waitForGpu(data.error, signal);
      signal.throwIfAborted();
    }
    if (!response.ok || data?.error) {
      if (data?.kind === "stale") stale(input.source);
      const fallback = response.status === 403 ? "接続を確認できません。スタジオを開き直してください。" :
        "生成できませんでした。設定を確認してください。";
      const error = new Error(data?.error || fallback);
      // 全候補が同じ設定を使うため、入力や接続が拒否されたら次の1枚は送らない。
      if ([400,401,403].includes(response.status) || ["vram","model","connection","storage"].includes(data?.kind)) {
        error.stopBatch = true;
      }
      if (response.status === 400 && !data?.kind) error.invalidSettings = true;
      throw error;
    }
    if (data?.mode !== mode || typeof data.url !== "string" || !/^\/image\/[a-f0-9]{32}$/.test(data.url)
        || (mode === "adult" ? "image_id" in data : !WorkMeter.validId(data.image_id))
        || !Number.isFinite(data.seconds) || !Number.isInteger(data.seed) || typeof data.filename !== "string") {
      throw new Error("画像の区分または生成結果を確認できませんでした。");
    }
    if ((input.raw_prompt ?? false) !== (data.raw_prompt ?? false) ||
        !sameStudioReference(input.reference, data.reference)) {
      throw Object.assign(new Error("参照画像または本文の設定が生成結果と一致しません。PCでスタジオを再起動してください。"),
        {stopBatch:true, invalidSettings:true});
    }
    signal.throwIfAborted();
    // iPhone接続には制作条件を保存する操作がないため、参照画像を保存用に保持しない。
    if (!window.mobileAccess) recipes.remember(data, input, file);
    return data;
  }

  async function finish(url, scale, ticket) {
    const body = JSON.stringify({mode, url, scale, accepted:true, ticket});
    let response, data;
    try {
      response = await studioFetch("/api/finish", {
        method:"POST", cache:"no-store", redirect:"error", signal,
        headers:{...headers,"Content-Type":"application/json"}, body
      });
      data = await response.json();
    } catch {
      throw new Error("応答がありません。再試行前に書き出し先を確認してください。");
    }
    if (data?.kind === "stale") stale(url);
    if (!response.ok) throw new Error(data?.error || "保存する画像を確認してください。");
    if (data?.mode !== mode || data.scale !== scale ||
        (ticket ? !data.saved?.startsWith("finished/" + mode + "/final_") : !/^[a-f0-9]{32}$/.test(data.ticket))) {
      throw new Error("書き出し結果を確認できませんでした。");
    }
    signal.throwIfAborted();
    return data;
  }

  async function saveConditions(url, include) {
    const body = await recipes.payload(url, include);
    if (body.mode !== mode || signal.aborted) throw new Error("区分を選び直してください。");
    let response, data;
    try {
      response = await fetch("/api/conditions", {
        method:"POST", cache:"no-store", redirect:"error", signal,
        headers:{...headers, "Content-Type":"application/json"}, body:JSON.stringify(body)
      });
      data = await response.json();
    } catch {
      throw new Error("保存結果を確認できません。もう一度保存する前に保存先を確認してください。");
    }
    if (!response.ok) throw new Error(data?.error || "制作条件を保存できませんでした。");
    if (data.mode !== mode || data.prompt_included !== include || typeof data.saved !== "string" ||
        !data.saved.startsWith("conditions/" + mode + "/") ||
        !/^conditions\/(general|adult)\/\d{8}-\d{6}-[a-f0-9]{32}\/conditions\.json$/.test(data.saved)) {
      throw new Error("制作条件の保存先を確認できませんでした。");
    }
    return data.saved;
  }

  // 一般向けの既知の照合値だけを送る。ブラウザー側から保存先は指定できない。
  async function lookup(row, thumbnail, cancel) {
    if (mode !== "general" || !WorkLibrary.valid(row) || WorkLibrary.isSource(row)) {
      throw new Error("一般向けの作品を選び直してください。");
    }
    const input = {mode, image_id:row.hash};
    if (row.ref) input.work_ref = row.ref;
    used = true;
    const response = await fetch(thumbnail ? "/api/works/thumbnail" : "/api/works/open", {
      method:"POST", cache:"no-store", redirect:"error", signal:AbortSignal.any([signal, cancel]),
      headers:{...headers, "Content-Type":"application/json"}, body:JSON.stringify(input)
    });
    if (!response.ok) throw new Error("保存済みのPNGを確認できません。移動・変更・削除されていないか確認してください。");
    if (thumbnail) {
      if (response.headers.get("Content-Type") !== "image/png") throw new Error("縮小画像を取得できません。");
      return response.blob();
    }
    const item = await response.json();
    if (item?.mode !== mode || item.image_id !== row.hash || !WorkLibrary.digest(item.work_ref) ||
        (row.ref && item.work_ref !== row.ref) || !/^\/image\/[0-9a-f]{32}$/.test(item.url) ||
        typeof item.filename !== "string" || !Number.isInteger(item.width) || !Number.isInteger(item.height)) {
      throw new Error("選んだ作品と保存済みの画像が一致しません。");
    }
    signal.throwIfAborted();
    recipes.remember(item);
    const image = await load(item);
    if (image.naturalWidth !== item.width || image.naturalHeight !== item.height || cancel.aborted) {
      discard(image);
      throw new Error("画像を開き直してください。");
    }
    return {mode, image_id:row.hash, url:item.url, filename:item.filename, width:item.width,
      height:item.height, image, restored:true, piece:row};
  }

  async function restore(input, cancel) {
    used = true;
    let response, result;
    const active = AbortSignal.any([signal, cancel]);
    try {
      response = await fetch("/api/restore", {
        method:"POST", cache:"no-store", redirect:"error", signal:active,
        headers:{...headers, "Content-Type":"application/json"}, body:JSON.stringify({...input, mode})
      });
      result = await response.json();
    } catch {
      throw new Error("制作条件を受け取れません。接続を確認して再度照合してください。");
    }
    active.throwIfAborted();
    if (!response.ok) throw new Error(result?.error || "制作条件を読み込めません。");
    if (result?.mode !== mode || !["generate","inpaint"].includes(result.operation) ||
        !Array.isArray(result.issues) || !Array.isArray(result.warnings) || !result.settings ||
        typeof result.prompt_included !== "boolean") throw new Error("制作条件の区分と形式を確認してください。");
    if (input.ticket && !sameStudioReference(result.reference, result.settings.reference)) {
      throw new Error("保存した参照画像と設定の組み合わせを確認してください。");
    }
    return result;
  }

  async function revoke() {
    // 区分変更時の一時的な切断には、同じ鍵で終了通知だけを再送する。
    for (const delay of [0, 500, 2000]) {
      if (delay) await new Promise(resolve => setTimeout(resolve, delay));
      try {
        const response = await studioFetch("/api/revoke", {
          method:"POST", keepalive:true, redirect:"error", signal:AbortSignal.timeout(5000),
          headers:{...headers, "Content-Type":"application/json"}, body:"{}"
        });
        if (response.ok) return;
      } catch { /* 強制終了などで全て届かなかった場合はサーバー側でも期限切れにする。 */ }
    }
  }

  function close() {
    controller.abort();
    recipes.clear();
    expired.clear();
    // 終了通知を送れない場合も、この画面で表示・保存に使った全URLを直ちに失効させる。
    retain();
    if (used) void revoke();
  }

  return {mode, request, receive, lookup, decode, retain, discard, close, finish, expired:url=>expired.has(url),
    conditions:url => recipes.summary(url), saveConditions, restore};
}
