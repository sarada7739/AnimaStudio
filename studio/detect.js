"use strict";

// アニメ顔の初期枠だけを推定する。分類器はローカル配信の vendor/animeface.js に同梱。
async function detectAnimeFace(source, signal) {
  if (typeof animeFaceCascade === "undefined" || signal?.aborted) return null;
  const {width, height} = source;
  const scale = Math.min(1, 320 / Math.max(width, height));
  const stride = Math.round(width * scale) + 1;
  const rows = Math.round(height * scale) + 1;
  const sums = new Int32Array(stride * rows);
  const gray = new Uint8Array(stride * rows);
  const xs = new Int32Array(stride);

  // 端末ごとの縮小フィルターの差を避け、原画の積分画像から各画素の平均輝度を求める。
  const sw = width + 1;
  const original = new Int32Array(sw * (height + 1));
  const rgba = source.getContext("2d").getImageData(0, 0, width, height).data;
  for (let y=1, i=0; y<=height; y++) {
    let row = 0;
    for (let p=sw*y+1; p<=sw*y+width; p++, i+=4) {
      row += Math.round(rgba[i]*0.299 + rgba[i+1]*0.587 + rgba[i+2]*0.114);
      original[p] = row + original[p-sw];
    }
  }

  // 縮小した画像ごとに輝度を均等化し、任意の矩形和を4点から求められるようにする。
  function integral(w, h) {
    for (let x=0; x<=w; x++) xs[x] = Math.round(x*width/w);
    const hist = new Int32Array(256);
    for (let y=0, i=0; y<h; y++) {
      const top = Math.round(y*height/h), bottom = Math.round((y+1)*height/h);
      for (let x=0; x<w; x++, i++) {
        const a = xs[x], b = xs[x+1];
        const value = original[top*sw+a] + original[bottom*sw+b] - original[top*sw+b] - original[bottom*sw+a];
        gray[i] = Math.round(value / ((b-a)*(bottom-top)));
        hist[gray[i]]++;
      }
    }
    let total = 0;
    for (let i=0; i<256; i++) {
      total += hist[i];
      hist[i] = Math.round(total * 255 / (w*h));
    }
    for (let y=1, i=0; y<=h; y++) {
      let row = 0;
      for (let p=stride*y+1; p<=stride*y+w; p++, i++) {
        row += hist[gray[i]];
        sums[p] = row + sums[p-stride];
      }
    }
  }

  function sum(p, w, h) {
    return sums[p] + sums[p+h+w] - sums[p+w] - sums[p+h];
  }

  // 24×24の窓を判定する。中心の矩形と周囲8個の輝度和を比較し、左上から時計回りに符号化する。
  function match(origin) {
    for (const stage of animeFaceCascade) {
      let score = 0;
      for (let i=1; i<stage.length; i++) {
        const f = stage[i];
        const w = f[2], h = f[3]*stride;
        const p = origin + f[0] + f[1]*stride + w + h;
        const c = sum(p, w, h);
        const code = (sum(p-w-h,w,h) >= c ? 128 : 0) | (sum(p-h,w,h) >= c ? 64 : 0)
          | (sum(p+w-h,w,h) >= c ? 32 : 0) | (sum(p+w,w,h) >= c ? 16 : 0)
          | (sum(p+w+h,w,h) >= c ? 8 : 0) | (sum(p+h,w,h) >= c ? 4 : 0)
          | (sum(p-w+h,w,h) >= c ? 2 : 0) | (sum(p-w,w,h) >= c ? 1 : 0);
        score += (f[6 + (code >> 5)] & (1 << (code & 31))) ? f[4] : f[5];
      }
      if (score < stage[0]) return false;
    }
    return true;
  }

  // 近い位置で複数回検出できた顔を採用する。複数人なら大きな顔を優先する。
  const faces = [];
  function vote(x, y, size) {
    const face = faces.find(item => size <= 1.5*item.size &&
      Math.abs(item.x-x) <= 0.22*item.size && Math.abs(item.y-y) <= 0.22*item.size);
    if (!face) return faces.push({x, y, size, count:1});
    face.count++;
    face.x += (x - face.x) / face.count;
    face.y += (y - face.y) / face.count;
    face.size += (size - face.size) / face.count;
  }
  let last = performance.now();
  async function scan(s, candidates) {
    if (performance.now() - last > 32) {
      await new Promise(resolve => setTimeout(resolve, 0));
      last = performance.now();
    }
    if (signal?.aborted) return;
    const w = Math.round(width*s), h = Math.round(height*s);
    integral(w, h);
    const step = candidates || Math.max(w,h) <= 160 ? 1 : 2;
    for (let y=0; y<=h-24; y+=step) {
      for (let x=0; x<=w-24; x+=step) {
        if (candidates) {
          if (x%2===0 && y%2===0) continue;
          if (!candidates.some(face => Math.abs(x+12-face.x*s) <= .22*face.size*s &&
            Math.abs(y+12-face.y*s) <= .22*face.size*s)) continue;
        }
        if (match(y*stride+x)) vote((x+12)/s, (y+12)/s, 24/s);
      }
    }
  }
  for (let s=scale; Math.round(Math.min(width, height)*s)>=24; s/=1.1) {
    await scan(s);
    if (signal?.aborted) return null;
  }
  // 全身画などで小さな顔を取りこぼしたときだけ、候補付近の未検査の画素を補う。
  if (!faces.some(face => face.count >= 4)) {
    const weak = faces.filter(face => face.count >= 2);
    for (let s=scale; weak.length && Math.round(Math.max(width, height)*s)>160; s/=1.1) {
      const nearby = weak.filter(face => 24/s <= 1.5*face.size && 24/s >= face.size/1.5);
      if (nearby.length) await scan(s, nearby);
      if (signal?.aborted) return null;
    }
  }
  const best = faces.filter(item => item.count >= 4).sort((a,b) => b.size - a.size)[0];
  if (!best) return null;
  // 前髪までを含め、元の背景や襟が残りにくいように顔の近くに枠を置く。
  return {x:best.x/width, y:(best.y - 0.20*best.size)/height,
    rx:0.48*best.size/width, ry:0.60*best.size/height};
}
