"use strict";

// QRコードの接続情報はURLのフラグメントで受け取り、すぐにアドレス欄から取り除く。
window.mobileAccess = (() => {
  const $ = id => document.getElementById(id);
  const qr = location.hash.slice(1);
  if (location.hash) history.replaceState(null,"","/");
  const slot = "anima.phone";
  let key = "";
  let heartbeat;
  let misses = 0;
  let active = false;
  let editorTop = 0;
  let albumMode = "general";
  let listing, pageRequest, detailRequest, original;
  let index = 0;
  const thumbs = [];
  const dialog = $("album-detail");
  const stage = $("album-stage");
  const grid = $("album-grid");
  const link = $("album-download");
  const login = $("pair-message");
  const vpn = document.body.dataset.network === "tailscale";
  const retry = $("pair-retry");
  if (vpn) $("pair-guide").textContent = "Tailscale接続です。両端末のVPNをオンにして、このタブを閉じずに使ってください。";

  function store(value) {
    key = value;
    try {
      if (value) sessionStorage.setItem(slot,value);
      else sessionStorage.removeItem(slot);
    } catch { /* 保存できない場合は今のページだけで使う。 */ }
  }

  function lock(message, interrupted=false) {
    clearInterval(heartbeat);
    // 外出時の一時的な圏外では、このタブの鍵を維持する。接続期限の延長はしない。
    if (!interrupted) store("");
    retry.hidden = !interrupted;
    active = false;
    clearAlbum();
    for (const d of document.querySelectorAll("dialog[open]")) d.close();
    document.body.classList.add("locked");
    $("pair-code").value = "";
    login.textContent = message;
  }

  async function phoneFetch(path,options={}) {
    if (!key || (!active && path !== "/api/connected") ||
        !/^\/(?:api|image|album)\//.test(path) || new URL(path,location.origin).origin !== location.origin) {
      throw new Error("PCに接続してください。");
    }
    // 接続時と同じfetchの既定モードでOriginを送り、送信先を上で固定する。
    const response = await fetch(path,{
      ...options, cache:"no-store", redirect:"error", credentials:"omit",
      headers:{...options.headers, "X-Anima-Phone":key}
    });
    if (response.status === 401) lock("接続が終了しました。PCで新しい番号を表示してください。");
    return response;
  }

  const post = data => ({method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(data)});

  async function connected() {
    if (!key) return false;
    try {
      const response = await phoneFetch("/api/connected",{signal:AbortSignal.timeout(6000)});
      if (!response.ok || !(await response.json()).connected) return false;
      misses = 0;
      return true;
    } catch {
      if (!key) return false;
      misses++;
      if (vpn && (misses >= 2 || !active)) {
        lock("通信が途切れました。Tailscaleがオンになっていることを確認して再接続してください。",true);
      } else if (!vpn && misses >= 2) {
        lock("PCとの接続が切れました。Wi-FiとPCの接続状態を確認してください。");
      }
      return false;
    }
  }

  async function start(init) {
    let started = false;
    function enter() {
      active = true;
      retry.hidden = true;
      document.body.classList.remove("locked");
      $("pair-code").value = "";
      login.textContent = "";
      if (!started) {
        started = true;
        init();
      } else view(false);
      clearInterval(heartbeat);
      heartbeat = setInterval(() => { if (!document.hidden) connected(); },30000);
    }
    async function pair(code) {
      const button = $("pair-submit");
      if (button.disabled) return;
      button.disabled = true;
      login.textContent = "PCに接続中…";
      try {
        const response = await fetch("/api/pair",{...post({code}),signal:AbortSignal.timeout(8000),
          cache:"no-store",redirect:"error",credentials:"omit"});
        const data = await response.json();
        if (!response.ok || !/^[A-Za-z0-9_-]{43}$/.test(data.key)) {
          login.textContent = data.error || "PCの接続番号を確認してください。";
          return;
        }
        store(data.key);
        if (started) return location.reload();
        enter();
      } catch {
        login.textContent = "接続できません。PCの「iPhone接続」を確認してください。";
      } finally { button.disabled = false; }
    }
    $("pair-form").onsubmit = e => { e.preventDefault(); pair($("pair-code").value.trim()); };
    retry.onclick = async () => {
      retry.disabled = true;
      try { if (await connected()) enter(); }
      finally { retry.disabled = false; }
    };
    try { key = sessionStorage.getItem(slot) || ""; } catch { /* QRコードで接続できる。 */ }
    if (await connected()) return enter();
    if (/^[A-Za-z0-9_-]{43}$/.test(qr)) await pair(qr);
  }

  function releaseOriginal() {
    detailRequest?.abort();
    detailRequest = null;
    stage.replaceChildren();
    link.hidden = true;
    link.removeAttribute("href");
    if (original) URL.revokeObjectURL(original);
    original = null;
  }

  function closeDetail() {
    releaseOriginal();
    dialog.close();
    $("album-date").textContent = $("photo-status").textContent = "";
  }

  function clearAlbum() {
    pageRequest?.abort();
    pageRequest = listing = null;
    closeDetail();
    grid.replaceChildren();
    for (const url of thumbs.splice(0)) URL.revokeObjectURL(url);
    $("album-pages").hidden = $("album-note").hidden = true;
    $("album-count").textContent = "";
  }

  async function picture(item,kind,signal) {
    const response = await phoneFetch("/album/" + albumMode + "/" + kind + "/" + item.id,{signal});
    if (!response.ok || !response.headers.get("Content-Type")?.startsWith("image/")) throw new Error();
    const blob = await response.blob();
    signal.throwIfAborted();
    return URL.createObjectURL(blob);
  }

  async function showPhoto(position) {
    const item = listing?.items[position];
    if (!item) return;
    releaseOriginal();
    index = position;
    detailRequest = new AbortController();
    const {signal} = detailRequest;
    $("album-date").textContent = item.date;
    $("photo-prev").disabled = position === 0;
    $("photo-next").disabled = position === listing.items.length-1;
    $("photo-status").textContent = "原寸の画像を読み込み中…";
    if (!dialog.open) dialog.showModal();
    try {
      original = await picture(item,"full",signal);
      const image = new Image();
      image.alt = item.date + "の完成品";
      image.src = original;
      await image.decode();
      if (signal.aborted) return;
      stage.append(image);
      link.href = original;
      link.download = "Anima-" + albumMode + "-" + item.date.replace(/\D/g,"") + "-" +
        listing.page + "-" + (position+1) + ".png";
      link.hidden = false;
      $("photo-status").textContent = image.naturalWidth + " × " + image.naturalHeight + "　画像を長押しして写真に追加";
    } catch {
      if (!signal.aborted) $("photo-status").textContent = "開けませんでした。一覧を更新してください。";
    }
  }

  async function loadAlbum(page=1) {
    clearAlbum();
    const mode = albumMode;
    pageRequest = new AbortController();
    const {signal} = pageRequest;
    for (const button of $("album-filters").children) button.setAttribute("aria-pressed",String(button.value === mode));
    $("album-count").textContent = "読み込み中…";
    try {
      const response = await phoneFetch("/api/album",{...post({mode,page}),signal});
      const data = await response.json();
      if (signal.aborted) return;
      if (!response.ok || data.mode !== mode) throw new Error();
      listing = data;
      $("album-count").textContent = "完成品　" + data.total + "枚";
      $("album-note").hidden = data.total > 0;
      $("album-note").textContent = "この区分の完成品はまだありません。生成した絵の「保存」にチェックして保存すると、ここに表示されます。";
      $("album-pages").hidden = data.pages <= 1;
      $("album-prev").disabled = data.page <= 1;
      $("album-next").disabled = data.page >= data.pages;
      $("album-page").textContent = data.page + " / " + data.pages;
      // 一覧では縮小画像だけを取得し、原寸は選んだときに限って読み込む。
      const slots = data.items.map((item,n) => {
        const button = document.createElement("button");
        button.type = "button";
        button.setAttribute("aria-label",item.date + "の完成品 " + (n+1));
        button.onclick = () => showPhoto(n);
        grid.append(button);
        return button;
      });
      let next = 0;
      async function worker() {
        while (!signal.aborted && next < slots.length) {
          const n = next++;
          try {
            const url = await picture(data.items[n],"thumb",signal);
            thumbs.push(url);
            const image = new Image();
            image.alt = "";
            image.src = url;
            slots[n].append(image);
          } catch { if (!signal.aborted) slots[n].textContent = "読込失敗"; }
        }
      }
      await Promise.all([worker(),worker(),worker()]);
    } catch {
      if (!signal.aborted) $("album-count").textContent = "取得できませんでした。「更新」を押してください。";
    }
  }

  function view(album) {
    if (album && $("album").hidden) editorTop = window.scrollY;
    $("mobile-editor").setAttribute("aria-pressed",String(!album));
    $("mobile-album").setAttribute("aria-pressed",String(album));
    $("album").hidden = !album;
    document.body.classList.toggle("album-view",album);
    if (album) {
      albumMode = $("editor").elements.mode.value;
      loadAlbum();
    } else clearAlbum();
    window.scrollTo(0,album ? 0 : editorTop);
  }
  $("mobile-album").onclick = () => view(true);
  $("mobile-editor").onclick = () => view(false);
  $("mobile-leave").onclick = async () => {
    if (!confirm("PCとの接続を終了しますか？ 保存したPNGはPCに残ります。")) return;
    try { await phoneFetch("/api/disconnect",{...post({}),signal:AbortSignal.timeout(5000)}); }
    catch { /* PCに届かない場合でも端末の鍵を手放す。 */ }
    lock("切断しました。再接続するにはPCで新しい番号を表示してください。");
  };
  for (const button of $("album-filters").children) button.onclick = () => { albumMode = button.value; loadAlbum(); };
  $("album-refresh").onclick = () => loadAlbum();
  for (const [id,delta] of [["prev",-1],["next",1]]) {
    $("album-"+id).onclick = () => { if (listing) loadAlbum(listing.page+delta); window.scrollTo(0,0); };
    $("photo-"+id).onclick = () => showPhoto(index+delta);
  }
  $("album-close").onclick = closeDetail;
  dialog.oncancel = e => { e.preventDefault(); closeDetail(); };
  document.addEventListener("visibilitychange",() => { if (!document.hidden && active) connected(); });
  window.addEventListener("pagehide",clearAlbum);
  return {start,fetch:phoneFetch,editing:() => active && $("album").hidden};
})();
