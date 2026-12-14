"use strict";

// 実行前の保留と確認できた場合だけ待機する。接続断や処理中の失敗では再送しない。
function gpuHeld(data) {
  return data?.waiting === true && typeof data.error === "string" &&
    ["video", "video_unknown", "vram_wait", "busy"].includes(data.kind);
}

function waitForGpu(reason, signal) {
  const dialog = document.getElementById("gpu-dialog");
  const text = document.getElementById("gpu-reason");
  const check = document.getElementById("gpu-check");
  const cancel = document.getElementById("gpu-cancel");
  return new Promise((resolve, reject) => {
    // 直前の確認応答が遅れても、取消後や次の待機中にジョブを送らない。
    const controller = new AbortController();
    const options = {signal:controller.signal};
    let timer;
    function finish(error) {
      if (controller.signal.aborted) return;
      controller.abort();
      clearTimeout(timer);
      dialog.close();
      text.textContent = "";
      if (error) reject(error);
      else resolve();
    }
    function stop(event) {
      event?.preventDefault();
      finish(Object.assign(new Error("待機を取り消しました。この1枚は生成していません。"), {cancelledWait:true}));
    }
    function schedule(message) {
      text.textContent = message;
      check.disabled = false;
      check.textContent = "今すぐ再確認";
      timer = setTimeout(poll, 10000);
    }
    async function poll() {
      if (controller.signal.aborted || check.disabled) return;
      clearTimeout(timer);
      check.disabled = true;
      check.textContent = "確認中…";
      let state;
      try {
        const response = await studioFetch("/api/gpu", {
          signal:AbortSignal.any([controller.signal, AbortSignal.timeout(12000)]),
          cache:"no-store", redirect:"error"
        });
        if (!response.ok) throw new Error();
        state = await response.json();
      } catch {
        if (!controller.signal.aborted) schedule("接続を確認できません。スタジオが起動しているか確認してください。");
        return;
      }
      if (controller.signal.aborted) return;
      if (document.hidden || signal.aborted) return stop();
      if (state?.ready === true && !state.error) return finish();
      if (gpuHeld(state)) return schedule(state.error);
      finish(Object.assign(new Error(state?.error || "GPUの状態を確認できません。スタジオを再起動してください。"),
        {stopBatch:true}));
    }
    if (document.hidden || signal.aborted) return stop();
    check.addEventListener("click", poll, options);
    cancel.addEventListener("click", stop, options);
    dialog.addEventListener("cancel", stop, options);
    signal.addEventListener("abort", stop, options);
    document.addEventListener("visibilitychange", () => { if (document.hidden) stop(); }, options);
    schedule(reason);
    dialog.showModal();
  });
}
