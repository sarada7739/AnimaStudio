"use strict";

// 送信前に確認できるよう、オフラインの語彙と文章の組み立てだけを使う。
const draftFields = {
  person:["人物",{woman:"成人女性",man:"成人男性",pair:"成人女性と成人男性",adult:"成人・性別指定なし"}],
  hue:["服の色",{red:"赤",blue:"青",green:"緑",yellow:"黄",white:"白",black:"黒",purple:"紫",orange:"オレンジ"}],
  clothes:["服装",{jacket:"ジャケット",shirt:"シャツ",sweater:"セーター",coat:"コート",dress:"ワンピース",none:"指定なし"}],
  position:["位置",{center:"中央",left:"左",right:"右"}],
  angle:["画角",{waist:"腰から上",full:"全身",portrait:"顔を中心に",wide:"遠景"}],
  object:["小物",{none:"指定なし",mug:"マグカップ",book:"本",box:"箱",umbrella:"傘",ball:"ボール"}],
  scene:["背景",{cafe:"窓辺のカフェ",park:"公園",street:"街角",gallery:"美術館",shore:"海辺",forest:"森",station:"駅のホーム",blank:"無地",none:"指定なし"}],
  light:["光",{day:"やわらかな昼光",sunset:"夕暮れ",night:"街灯の光",moon:"月明かり",none:"指定なし"}],
  action:["動作・ポーズ",{none:"指定なし",walk:"歩く",run:"走る",turn:"振り返る",sit:"座る",dance:"踊る",lean:"壁にもたれる",lie:"横たわる"}],
  expression:["表情",{none:"指定なし",smile:"微笑む",laugh:"笑う",serious:"真剣",surprise:"驚き",blush:"頬を染める",eyes:"目を閉じる"}]
};

const adultDraftFields = {
  ...draftFields,
  clothes:["服装",{...draftFields.clothes[1],lingerie:"レースの下着",robe:"シルクのガウン",stockings:"下着とストッキング",nude:"裸身"}],
  scene:["背景",{...draftFields.scene[1],bedroom:"寝室",suite:"ホテルの一室",bath:"浴室",studio:"撮影スタジオ"}],
  light:["光",{...draftFields.light[1],candle:"ろうそくの光",neon:"ネオン",dim:"間接照明"}],
  rating:["本文に加えるタグ",{none:"追加なし",nsfw:"NSFW",rating_explicit:"rating_explicit"}],
  mood:["演出",{none:"指定なし",romantic:"ロマンチック",sensual:"官能的",boudoir:"ブドワール",figure:"人体のデッサン"}]
};

function composeDraft(values, {adult=false, extra=""}={}) {
  for (const [key,[,choices]] of Object.entries(adult ? adultDraftFields : draftFields)) {
    if (!Object.hasOwn(choices,values[key])) throw new Error("項目を選び直してください。");
  }
  const {person,hue,clothes,position,angle,object,scene,light,action,expression} = values;
  const camera = {waist:"waist up",full:"full body, head to toe, both feet visible",portrait:"close-up portrait",wide:"wide shot"};
  const background = {cafe:"at a window table in a cafe",park:"in a leafy park",street:"at a street corner",gallery:"in an art gallery",
    shore:"on a sandy beach",forest:"in a forest",station:"on a railway platform",blank:"against a plain background",
    bedroom:"in a bedroom",suite:"in a hotel suite",bath:"in a bathroom",studio:"in a photography studio"};
  const lights = {day:"soft daylight",sunset:"peach sunset, golden rim light",night:"warm streetlights at night",
    moon:"soft moonlight",candle:"warm candlelight",neon:"neon lighting",dim:"dim indirect lighting"};
  const actions = {walk:"walking",run:"running",turn:"looking back over the shoulder",sit:"sitting down",dance:"dancing",
    lean:"leaning against a wall",lie:"lying down"};
  const expressions = {smile:"gentle smile",laugh:"laughing",serious:"serious expression",surprise:"surprised expression",
    blush:"blushing",eyes:"eyes closed"};
  const moods = {romantic:"romantic atmosphere",sensual:"sensual mood",boudoir:"boudoir illustration",figure:"life drawing"};
  const pair = person === "pair";
  const place = position === "center" ? "in the center" : "on the " + position;
  const color = clothes === "none" || clothes === "nude" ? "" : hue;
  const outfits = {lingerie:hue+" lace lingerie",stockings:hue+" lingerie and stockings"};
  const garment = (hue === "orange" ? "an " : "a ") + hue + " " + (clothes === "robe" ? "silk robe" : clothes);
  const outfit = color ? " wearing " + (outfits[clothes] || garment) : clothes === "nude" ? ", nude" : "";
  const woman = "a 30-year-old woman";
  const man = "a 35-year-old man";
  const solo = {woman,man,adult:"an adult"};
  const subject = pair
    ? "two adults side by side, " + woman + " on the left" + outfit + ", " + man + " on the right" +
      (color ? " wearing a " + (hue === "black" ? "white" : "black") + " shirt" : "")
    : "solo, " + solo[person] + " " + place + outfit;
  const prop = object === "none" ? "" : (pair ? "both holding the same single " : "holding one ") + object;
  const rating = adult && values.rating !== "none" ? values.rating : "";
  const prompt = [rating,"anime illustration",adult && "fictional adult characters",camera[angle],subject,
    actions[action],expressions[expression],prop,background[scene],lights[light],adult && moods[values.mood],"crisp cel shading"]
    .filter(Boolean).join(", ") + "." + (extra ? "\n" + extra : "");
  return {prompt, targets:{people:pair ? 2 : 1, color, object:prop ? object : null, count:prop ? 1 : null}};
}

let lastDraft = null;
function draftTargets(prompt) {
  return lastDraft && lastDraft.prompt === prompt ? {...lastDraft.targets} : null;
}

async function copyPromptText(preview, current, feedback) {
  const text = preview.value;
  let copied = false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      copied = true;
    } else {
      // 家庭内のHTTP接続ではクリップボードAPIを利用できない場合がある。
      preview.focus();
      preview.select();
      copied = document.execCommand("copy");
    }
  } catch {
    // 拒否された場合も選択した本文を手動でコピーできるようにする。
  }
  if (!current() || text !== preview.value) return;
  if (!copied) {
    preview.focus();
    preview.select();
  }
  feedback(copied ? "コピーしました。" : "選択した文章を手動でコピーしてください。");
}

function createTranslationPanel({busy, input, isAdult, model, hasReference}) {
  const $ = id => document.getElementById("translate-" + id);
  const dialog = $("dialog"), text = $("text"), format = $("format"), preview = $("preview");
  const run = $("run"), cancel = $("cancel"), copy = $("copy"), apply = $("apply");
  const status = $("status");
  const mode = () => isAdult() ? "adult" : "general";
  const hint = "「自動」はAnima用に英文、SDXL系用に英語のタグを作ります。";
  let request = null;
  let result = null;
  let opened = false;

  function message(value=hint) {
    status.textContent = value;
    status.toggleAttribute("data-active",value !== hint);
  }
  function update() {
    const pending = Boolean(request);
    text.disabled = format.disabled = run.hidden = pending;
    cancel.hidden = !pending;
    run.disabled = pending || !text.value.trim() || text.value.length > text.maxLength;
    preview.disabled = pending || !result;
    copy.disabled = apply.disabled = preview.disabled || !preview.value.trim() || preview.value.length > input.maxLength;
    $("count").textContent = text.value.length + " / " + text.maxLength;
    $("result-count").textContent = preview.value.length + " / " + input.maxLength;
    if (text.value.length > text.maxLength) message("日本語の文章を" + text.maxLength + "文字以内に短くしてください。");
  }
  function clearResult() {
    result = null;
    preview.value = "";
    message();
    update();
  }
  function stop() {
    request?.abort();
    request = null;
    update();
  }
  function close() {
    stop();
    if (dialog.open) dialog.close();
  }
  function reset() {
    close();
    text.value = "";
    format.value = "auto";
    opened = false;
    clearResult();
  }

  $("open").onclick = () => {
    if (busy() || document.hidden || document.querySelector("dialog[open]")) return;
    if (!opened && /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(input.value)) text.value = input.value;
    opened = true;
    $("mode").textContent = isAdult() ? "成人向け NSFW" : "一般向け";
    $("context").textContent = hasReference()
      ? "人物の参照画像は変換に使いません。変えたい場面や動作を書いてください。"
      : "人物や動作、場所、光などを自由に書いてください。";
    if (result && (result.model !== model.value || result.reference !== Boolean(hasReference()))) clearResult();
    message();
    update();
    dialog.showModal();
    dialog.scrollTop = 0;
  };
  $("close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  cancel.onclick = () => {
    stop();
    message("待機を取り消しました。PCでの変換処理はしばらく続く場合があります。");
  };
  text.oninput = format.onchange = clearResult;
  preview.oninput = () => { message(); update(); };
  run.onclick = async () => {
    if (busy() || document.hidden || !dialog.open || run.disabled) return;
    const data = {text:text.value, mode:mode(), model:model.value, reference:Boolean(hasReference()), format:format.value};
    const controller = request = new AbortController();
    const current = () => request === controller && dialog.open && data.mode === mode();
    message("PCで変換中です。文章の長さによっては時間がかかります。");
    update();
    try {
      const response = await studioFetch("/api/translate", {
        method:"POST", cache:"no-store", redirect:"error", signal:controller.signal,
        headers:{"X-Studio-Session":studioRandomKey(),"Content-Type":"application/json"},
        body:JSON.stringify(data)
      });
      const output = await response.json();
      if (!current()) return;
      if (data.model !== model.value || data.reference !== Boolean(hasReference())) {
        clearResult();
        message("生成設定が変わりました。もう一度変換してください。");
        return;
      }
      if (!response.ok || output?.error) {
        message(output?.error || "変換できませんでした。PCのスタジオを確認してください。");
        return;
      }
      if (typeof output?.prompt !== "string" || !output.prompt.trim() || output.prompt.length > input.maxLength ||
          !["tags","sentence"].includes(output.format)) {
        message("変換結果を読み取れません。文章を短くしてもう一度変換してください。");
        return;
      }
      result = {model:data.model, reference:data.reference};
      preview.value = output.prompt;
      message(output.format === "tags" ? "英語のタグに変換しました。" : "英語の文章に変換しました。");
    } catch {
      if (current()) message("応答を受け取れません。PCとの接続を確認して、もう一度変換してください。");
    } finally {
      if (request === controller) {
        request = null;
        update();
      }
    }
  };
  copy.onclick = () => {
    if (!dialog.open || copy.disabled) return;
    const source = result;
    copyPromptText(preview, () => dialog.open && source === result && !request, message);
  };
  apply.onclick = () => {
    if (busy() || document.hidden || !dialog.open || apply.disabled) return;
    input.value = preview.value;
    lastDraft = null;
    close();
    input.dispatchEvent(new Event("input",{bubbles:true}));
    input.focus();
  };
  return {reset,close};
}

function createDraftPanel({busy, input, isAdult=()=>false, hasReference=()=>false}) {
  const $ = id => document.getElementById(id);
  const dialog = $("draft-dialog");
  const preview = $("draft-preview");
  const extra = $("draft-extra");
  const fields = $("draft-fields");
  const apply = $("draft-apply");
  const copy = $("draft-copy");
  const status = $("draft-status");
  let controls = {};
  let reference = false;
  let original = null;
  function buildFields() {
    const adult = isAdult();
    $("draft-title").textContent = adult ? "選択肢で組み立てる・NSFW" : "選択肢で組み立てる";
    for (const [key,[title,choices]] of Object.entries(adult ? adultDraftFields : draftFields)) {
      const label = document.createElement("label");
      const control = document.createElement("select");
      control.id = "draft-" + key;
      control.autocomplete = "off";
      for (const [value,name] of Object.entries(choices)) control.add(new Option(name,value));
      label.append(title,control);
      fields.append(label);
      controls[key] = control;
    }
  }
  function refresh() {
    const pair = controls.person.value === "pair";
    controls.position.disabled = pair;
    $("draft-pair").hidden = !pair;
    const values = Object.fromEntries(Object.entries(controls).map(([k,v])=>[k,v.value]));
    original = composeDraft(values,{adult:isAdult(),extra:extra.value});
    controls.hue.disabled = !original.targets.color;
    preview.value = original.prompt;
    validate();
  }
  function validate() {
    const over = preview.value.length > input.maxLength;
    $("draft-count").textContent = preview.value.length + " / " + input.maxLength;
    status.textContent = over ? "文章案を" + input.maxLength + "文字以内に短くしてください。" : "";
    copy.disabled = !preview.value.trim();
    apply.disabled = copy.disabled || over;
  }
  function close() {
    if (dialog.open) dialog.close();
    preview.value = "";
    status.textContent = "";
    original = null;
  }
  function reset() {
    close();
    lastDraft = null;
    extra.value = "";
    reference = false;
    fields.replaceChildren();
    controls = {};
    $("draft-pair").hidden = true;
  }
  $("draft-open").onclick = () => {
    if (busy() || document.hidden || document.querySelector("dialog[open]")) return;
    if (!controls.person) buildFields();
    // 参照を付けた直後は、元の人物に初期設定の性別や赤いジャケットを指定しない。
    const attached = Boolean(hasReference());
    if (attached !== reference) {
      reference = attached;
      controls.person.value = attached ? "adult" : "woman";
      controls.clothes.value = attached ? "none" : "jacket";
    }
    refresh();
    dialog.showModal();
    dialog.scrollTop = 0;
  };
  $("draft-close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  fields.onchange = refresh;
  extra.oninput = refresh;
  preview.oninput = validate;
  copy.onclick = () => {
    if (!dialog.open || copy.disabled) return;
    const draft = original;
    copyPromptText(preview, () => dialog.open && draft === original, value => { status.textContent = value; });
  };
  apply.onclick = () => {
    if (busy() || document.hidden || !dialog.open || !original || apply.disabled) return;
    input.value = preview.value;
    lastDraft = original.prompt === input.value ? original : null;
    close();
    input.dispatchEvent(new Event("input",{bubbles:true}));
    input.focus();
  };
  return {reset,close};
}

if (typeof module !== "undefined") module.exports = {composeDraft,draftFields,adultDraftFields,draftTargets};
