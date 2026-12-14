"use strict";

// 接続先もコードもこのPCだけで扱う。QRコードの描画に外部サービスは使わない。
(() => {
  const $ = id => document.getElementById(id);
  const dialog = $("phone-dialog");
  const open = $("phone-open");
  const address = $("phone-address");
  const device = $("phone-device");
  const home = $("phone-home");
  const remote = $("phone-remote");
  const refresh = $("phone-refresh");
  const trusted = $("phone-trusted");
  const start = $("phone-start");
  const stop = $("phone-stop");
  const error = $("phone-error");
  const canvas = $("phone-qr");
  let timer, lastCode, busy = false;
  let mode = "home";

  function selectMode(value) {
    mode = value;
    const vpn = value === "tailscale";
    home.setAttribute("aria-pressed",String(!vpn));
    remote.setAttribute("aria-pressed",String(vpn));
    $("phone-lan").hidden = vpn;
    $("phone-vpn").hidden = !vpn;
    $("phone-confirm").textContent = vpn ? "選んだアドレスが自分のiPhoneと一致しています" : "信頼できる自宅のネットワークです";
    trusted.checked = false;
    device.replaceChildren();
    address.replaceChildren();
    $("phone-devices").hidden = true;
    $("phone-hint").textContent = "";
  }

  function findDevices(value) {
    if (busy) return;
    selectMode(value);
    $("phone-status").textContent = value === "tailscale" ? "Tailscaleの端末を確認中…" : "自宅の接続先を確認中…";
    request("status");
  }

  function clearCode() {
    canvas.width = canvas.height = 1;
    lastCode = "";
    $("phone-url").textContent = $("phone-code").textContent = "";
    $("phone-pair").hidden = true;
  }

  function draw(link) {
    const qr = new window.StudioQR(0,0);
    qr.addData(link);
    qr.make();
    const n = qr.getModuleCount();
    canvas.width = canvas.height = (n + 8) * 8;
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff";
    ctx.fillRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle = "#000";
    for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
      if (qr.isDark(y,x)) ctx.fillRect((x + 4)*8,(y + 4)*8,8,8);
    }
  }

  function render(info) {
    const off = info.state === "off";
    const waiting = info.state === "waiting";
    if (info.mode) mode = info.mode;
    const vpn = mode === "tailscale";
    open.classList.toggle("active",!off);
    $("phone-status").textContent = off ? "接続はオフです" : waiting ?
      "接続待ち　残り " + Math.floor(info.remaining/60) + "分" + String(info.remaining%60).padStart(2,"0") + "秒・1台のみ" :
      "接続中　" + info.client + "　残り " + Math.ceil(info.remaining/60) + " 分";
    $("phone-setup").hidden = !off;
    stop.hidden = off;
    $("phone-connected").hidden = off || waiting;
    $("phone-route").hidden = off || !vpn;
    $("phone-route").textContent = off || !vpn ? "" :
      "Tailscale ・ " + info.target + " のみ許可。両端末のVPNをオンにし、外出中もSafariの同じタブを使ってください。";
    if (!waiting) clearCode();
    if (off) {
      selectMode(mode);
      if (vpn) {
        const list = info.devices || [];
        $("phone-hint").textContent = info.message || (info.mode ? "" : "画像スタジオを起動し直してください。");
        $("phone-devices").hidden = !list.length;
        if (list.length > 1) device.add(new Option("iPhoneを選んでください",""));
        // 端末名が長い場合も、照合するアドレスを先に見せる。
        for (const d of list) device.add(new Option(d.ip + " ・ " + (d.online ? "" : "（オフライン）") + d.name,d.id));
      } else {
        address.replaceChildren(...(info.addresses || []).map(ip => new Option(ip,ip)));
        if (!address.length) $("phone-status").textContent = "家庭内のIPv4アドレスがありません。PCの接続先を確認してください。";
      }
    } else if (waiting && dialog.open && lastCode !== info.qr) {
      $("phone-pair").hidden = false;
      $("phone-url").textContent = info.url;
      $("phone-code").textContent = info.code.slice(0,4) + " " + info.code.slice(4);
      canvas.hidden = true;
      if (window.StudioQR) {
        draw(info.url + "#" + info.qr);
        canvas.hidden = false;
        lastCode = info.qr;
      }
    }
  }

  function controls() {
    const hasTarget = mode === "tailscale" ? !!device.value : !!address.value;
    trusted.disabled = busy || !hasTarget;
    home.disabled = remote.disabled = refresh.disabled = device.disabled = address.disabled = busy;
    start.disabled = busy || !hasTarget || !trusted.checked;
    stop.disabled = busy;
  }

  async function request(action) {
    if (busy) return;
    clearTimeout(timer);
    busy = true;
    controls();
    const body = {action,mode};
    if (action === "start") {
      body.trusted = trusted.checked;
      if (mode === "tailscale") body.device = device.value;
      else body.address = address.value;
    }
    try {
      const response = await fetch("/api/phone",{
        method:"POST",cache:"no-store",redirect:"error",signal:AbortSignal.timeout(6000),
        headers:{"Content-Type":"application/json","X-Anima-Control":"phone"},body:JSON.stringify(body)
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error);
      error.hidden = true;
      render(data);
      if (action === "stop" && dialog.open) timer = setTimeout(() => request("status"),0);
    } catch (problem) {
      trusted.checked = false;
      $("phone-status").textContent = "操作を完了できませんでした";
      error.textContent = problem instanceof TypeError || problem instanceof DOMException ?
        "接続状態を確認できません。画像スタジオを確認してください。" : problem.message;
      error.hidden = false;
    } finally {
      busy = false;
      controls();
      if (open.classList.contains("active")) timer = setTimeout(() => dialog.open ? request("status") : checkActive(),dialog.open ? 3000 : 30000);
    }
  }

  async function checkActive() {
    // PCの画面を開き直したときも、コードは取得せず接続の有無だけを表示する。
    try {
      const r = await fetch("/api/phone/state",{cache:"no-store",redirect:"error"});
      const data = await r.json();
      if (dialog.open || busy) return;
      open.classList.toggle("active",!!data.active);
      if (data.active) timer = setTimeout(checkActive,30000);
    } catch { /* 一時的に接続できない場合は、次に開いたときに再確認する。 */ }
  }
  home.onclick = () => findDevices("home");
  remote.onclick = refresh.onclick = () => findDevices("tailscale");
  trusted.onchange = controls;
  address.onchange = device.onchange = () => { trusted.checked = false; controls(); };
  start.onclick = () => request("start");
  stop.onclick = () => request("stop");
  open.onclick = async () => {
    error.hidden = true;
    $("phone-setup").hidden = $("phone-connected").hidden = $("phone-route").hidden = stop.hidden = true;
    $("phone-status").textContent = "接続を確認中…";
    dialog.showModal();
    if (!window.StudioQR) {
      try { await import("/qr.js"); } catch { /* 手入力用のアドレスと番号は表示する。 */ }
    }
    if (dialog.open) request("status");
  };
  $("phone-close").onclick = () => dialog.close();
  dialog.onclose = clearCode;
  checkActive();
})();
