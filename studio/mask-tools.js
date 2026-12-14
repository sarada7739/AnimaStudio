"use strict";

// マスクは1画素1バイトで保持する。0だけを選択外とし、境界の中間階調も残す。
const MaskTools = (() => {
  function read(rgba, check = false) {
    const pixels = new Uint8Array(rgba.length / 4);
    let count = 0;
    for (let i = 0; i < pixels.length; i++) {
      const p = 4 * i;
      const value = rgba[p];
      if (check && (value !== rgba[p + 1] || value !== rgba[p + 2] || rgba[p + 3] !== 255)) {
        throw new Error("マスクには透過のない白黒のPNGを選んでください。");
      }
      pixels[i] = value;
      if (value) count++;
    }
    if (check && (!count || count === pixels.length)) {
      throw new Error("白と黒で画像の一部を選択したマスクを使ってください。");
    }
    return pixels;
  }

  // 隣り合う上下左右だけをたどる。行の端や斜めの隙間からはみ出さない。
  function neighbours(i, width, length, visit) {
    if (i % width) visit(i - 1);
    if ((i + 1) % width) visit(i + 1);
    if (i >= width) visit(i - width);
    if (i + width < length) visit(i + width);
  }

  // クリックした色に近い連続領域を加える。隣の色を基準にするとグラデーションを伝って漏れる。
  function flood(pixels, guard, rgba, width, start, tolerance) {
    if (guard?.[start]) throw new Error("保護していない場所を選んでください。");
    const next = pixels.slice();
    const seen = new Uint8Array(pixels.length);
    const queue = new Int32Array(pixels.length);
    let end = 0;
    function visit(i) {
      if (seen[i] || guard?.[i]) return;
      seen[i] = 1;
      for (let c = 0; c < 3; c++) {
        if (Math.abs(rgba[4 * i + c] - rgba[4 * start + c]) > tolerance) return;
      }
      next[i] = 255;
      queue[end++] = i;
    }
    visit(start);
    for (let k = 0; k < end; k++) neighbours(queue[k], width, pixels.length, visit);
    return next;
  }

  // 境界から1画素ずつ広げる、または狭める。保護領域は塗らず、その先にも広げない。
  function resize(pixels, guard, width, amount) {
    const next = pixels.slice();
    const grow = amount > 0;
    const queue = new Int32Array(pixels.length);
    let start = 0, end = 0;
    for (let i = 0; i < pixels.length; i++) {
      if (Boolean(next[i]) === grow) queue[end++] = i;
    }
    function visit(i) {
      if (Boolean(next[i]) === grow || (grow && guard?.[i])) return;
      next[i] = grow ? 255 : 0;
      queue[end++] = i;
    }
    for (let step = 0; step < Math.abs(amount) && start < end; step++) {
      const boundary = end;
      while (start < boundary) neighbours(queue[start++], width, pixels.length, visit);
    }
    return next;
  }

  function exclude(pixels, guard) {
    if (!guard) return pixels;
    const next = pixels.slice();
    for (let i = 0; i < pixels.length; i++) if (guard[i]) next[i] = 0;
    return next;
  }
  return {read, flood, resize, exclude};
})();

if (typeof module !== "undefined") module.exports = MaskTools;
