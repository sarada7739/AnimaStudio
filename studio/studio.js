"use strict";

const samplePrompt = "anime illustration, 1woman, solo, a 28-year-old female mountain guide with windswept short dark hair, amber eyes, vivid red scarf, ivory hiking jacket, upper body, three-quarter view, she looks over her shoulder and smiles softly, standing on a wooden mountain lookout, layers of alpine peaks and a winding lake far below, peach sunset, indigo clouds, golden rim light, crisp cel shading, finely drawn background";
const byId = id => document.getElementById(id);
const editor = byId("editor");
const onPhone = document.body.classList.contains("mobile");
const model = byId("model");
const qualityTags = byId("quality-tags");
const rawPrompt = byId("raw-prompt");
if (typeof createReferencePanel !== "function" || typeof detectAnimeFace !== "function") {
  byId("status").textContent = "再起動が必要です";
  byId("reason").hidden = false;
  byId("reason").textContent = "新しい機能を使うには、PCで画像スタジオを終了し、起動し直してください。";
  throw new Error("参照画像の画面を読み込めません。PCでスタジオを再起動してください。");
}
// 更新前から動いているサーバーは、再起動するまで新しい画面部品を配信できない。
const picker = typeof createModelPicker === "function" ? createModelPicker(model, qualityTags) : {
  sync() {}, update() {}, profile() {}, loraName:key => key, settings:() => ({}), checkStrength:() => true,
  activate(saved) { if (saved) qualityTags.checked = saved.quality_tags; },
  canRestore:saved => !saved.loras?.length
};
const handGuide = byId("hand-guide");
const handExample = byId("hand-example");
const compare = byId("compare");
const steps = editor.querySelector(".steps");
const stepChoices = editor.querySelectorAll('input[name="steps"]');
const promptInput = byId("prompt");
const seed = byId("seed");
const batchCount = byId("batch-count");
const picture = byId("picture");
const detail = byId("detail");
const generate = byId("generate");
const paintButton = byId("inpaint");
const paintDialog = byId("inpaint-dialog");
const pngInput = byId("png-file");
const pngDialog = byId("png-dialog");
const painter = createInpaintEditor(applyEdit, useEdit);
let paintSettings = null;
let session = null;
let fileRequest = 0;
const isAdult = () => editor.elements.mode.value === "adult";
let handGuides = {};
let result = null;
let previousResult = null;
let showingPrevious = false;
const displayedResult = () => showingPrevious ? previousResult : result;
let running = false;
let pageActive = true;
let available = false;
let pollTimer;
let statusRequest;
let generalModel = null;
let expectedReferencePatch;
let sdxlCharacter = false;
const isAnima = (key=model.value) => ["turbo","int8","aesthetic","four"].includes(key);
const canRedraw = (key=model.value) => isAnima(key) || (Boolean(key) && sdxlCharacter);
const references = createReferencePanel({
  busy:() => running, current:() => picture.querySelector("img:not([hidden])"),
  detect:detectAnimeFace, isAnima, canRedraw, prefixChanged:updateButton,
  changed() {
    expectedReferencePatch = undefined;
    if (references.settings().reference && promptInput.value === samplePrompt) promptInput.value = "";
    updateButton();
    if (references.settings().reference?.placement === "character") {
      byId("reference-character").scrollIntoView({block:"nearest"});
    } else promptInput.focus();
  }
});
function generationText() {
  return [references.prefix(), promptInput.value.trim()].filter(Boolean).join(", ");
}
let batch = null;
const batchSave = createBatchSave({
  owner:() => session, busy:() => running, start:() => beginJob("完成品を保存中"), end:finishJob
});
const batchPanel = createBatchPanel(selectCandidate,batchSave);
const comparison = createCandidateComparison(selectCandidate,batchSave);
const library = new WorkLibrary();
const works = createWorksPanel(library, {
  accepted:() => work.accepted(),
  current:displayedResult,
  live:id => [result, previousResult, ...(batch?.completed ?? [])].find(item =>
    item?.piece?.id === id && !session?.expired(item.url)),
  select:showWork
});
const work = createWorkPanel(displayedResult, () => running, (item, checkSize) => session.receive(item, checkSize),
  works.remember, (hash, id) => library.choice(hash, id));
const recipeLabels = {
  modelName:key => Array.from(model.options).find(option => option.value === key)?.textContent || key,
  loraName:picker.loraName,
  guideName:key => handGuides[key]?.label || (key === "none" ? "指定なし" : key)
};
const recipes = createRecipePanel({
  ...recipeLabels, current:displayedResult, session:() => session, busy:() => running
});
const restorePanel = createRestorePanel({
  ...recipeLabels, isAnima,
  beforeOpen() {
    if (!pageActive || document.hidden || running || document.querySelector("dialog[open]")) return null;
    fileRequest++;
    return session;
  },
  current:() => ({...settings(), ...references.settings(), size:editor.elements.size.value, seed:seed.value,
                  count:batchCount.value, prompt:generationText()}),
  apply(owner, data, source, mask) {
    const saved = data.settings;
    const option = Array.from(model.options).find(item => item.value === saved.model);
    if (!pageActive || running || owner !== session || data.mode !== editor.elements.mode.value ||
        !option || (saved.hand_guide !== "none" && !handGuides[saved.hand_guide])) {
      throw new Error("画面と保存時の設定が一致しません。モデルと区分を確認して再度照合してください。");
    }
    if (!picker.canRestore(saved)) {
      throw new Error("モデル設定やLoRAの一覧が変わりました。画面を再読み込みしてから復元してください。");
    }
    if (saved.reference?.placement === "character" && !canRedraw(saved.model)) {
      throw new Error("SDXLの人物参照が未準備です。PCで導入状況を確認し、画面を再読み込みしてください。");
    }
    // 起動時に不足していたモデルも、復元確定時の実ファイルの再照合に合格した版だけ有効に戻す。
    option.disabled = false;
    if (source) {
      // 修正の本文・設定を背後の生成欄に残さない。
      openEditor(source, source.image, {saved, mask, prompt:data.prompt});
      if (!paintDialog.open) throw new Error("部分修正の画面をもう一度開いてください。");
      return;
    }
    model.value = saved.model;
    references.restore(data.reference);
    expectedReferencePatch = data.reference ? saved.lllite : undefined;
    rawPrompt.checked = saved.raw_prompt === true;
    resetSteps(saved);
    editor.elements.steps.value = String(saved.steps);
    editor.elements.size.value = saved.width + "x" + saved.height;
    handGuide.value = saved.hand_guide;
    batchCount.value = "1";
    seed.value = saved.seed;
    promptInput.value = data.prompt;
    configureSeeds();
    showFourNote();
    showHandGuide();
    updateButton();
    if (!result) preview();
    message("error", "");
    byId("announcement").textContent = data.prompt_included ? "本文と生成条件を復元しました。" :
      "生成条件を復元しました。本文を入力してください。";
  }
});
const adult = createAdultPanel({
  beforeOpen() {
    if (!pageActive || document.hidden || running || !isAdult() || document.querySelector("dialog[open]")) return false;
    fileRequest++;
    return true;
  },
  currentNumber: () => displayedResult()?.number,
  async select(item) {
    if (!isAdult() || !pageActive || running) return;
    const request = ++fileRequest;
    const owner = session;
    const live = [result, previousResult, ...(batch?.completed ?? [])].find(entry => entry?.url === item.url);
    message("error", "");
    if (live) {
      // 候補は同じ参照で選択位置を保つ。過去の版には現在入力中の本文を流用しない。
      if (live === displayedResult() || batch?.completed.includes(live)) return showWork(live);
      return showWork({...item, image:live.image, fromList:true});
    }
    // 取得中に別の画像や区分を選んだ場合、遅れて届いた結果で上書きしない。
    const current = () => fileRequest === request && owner === session && !document.querySelector("dialog[open]");
    try {
      item.fromList = true;
      await owner.receive(item);
      if (!current()) return owner.discard(item.image);
      showWork(item);
    } catch (problem) {
      if (current()) message("error", problem.message);
    }
  },
  chooseModel(key) {
    if (!isAdult() || running || model.disabled || !enabledModel(key)) return;
    model.value = key;
    model.dispatchEvent(new Event("change"));
    byId("announcement").textContent = model.selectedOptions[0].textContent + "の" + editor.elements.steps.value + "ステップに設定しました。";
  }
});

const writing = {busy:() => running, input:promptInput, isAdult, model,
                 hasReference:() => Boolean(references.settings().reference)};
const drafts = createDraftPanel(writing);
const translations = createTranslationPanel(writing);
const favorites = createFavoritesPanel(() => session?.mode);
const finishing = createFinishPanel({
  current:displayedResult, owner:() => session, busy:() => running, savedSingle:batchSave.savedSingle
});

function message(id, text) {
  const element = byId(id);
  element.textContent = text;
  element.hidden = !text;
}

function enabledModel(name) {
  return Array.from(model.options).find(option => option.value === name && !option.disabled);
}

function paintModel() {
  if (model.value === "four") return enabledModel("int8") || enabledModel("turbo");
  return enabledModel(model.value);
}

function updateButton() {
  recipes.update();
  references.update();
  byId("translate-open").disabled = running;
  byId("draft-open").disabled = running;
  byId("favorites-open").disabled = running;
  finishing.update();
  byId("restore-open").disabled = running;
  byId("works-open").disabled = running || isAdult();
  model.disabled = !available || running || !model.value;
  picker.update();
  adult.update(running, key => !model.disabled && enabledModel(key));
  paintButton.disabled = model.disabled || !paintModel();
  byId("open-png").disabled = paintButton.disabled;
  rawPrompt.disabled = running;
  qualityTags.disabled = running || rawPrompt.checked;
  handGuide.disabled = running || rawPrompt.checked;
  handExample.disabled = running || rawPrompt.checked;
  steps.disabled = running;
  const text = generationText();
  const incompatible = references.settings().reference?.placement === "character" && !canRedraw();
  promptInput.required = !references.prefix();
  generate.disabled = model.disabled || !text || incompatible || references.reading() || text.length > promptInput.maxLength;
  batchCount.disabled = running;
  if (!running) {
    byId("action").textContent = batchCount.value === "1" ? "画像を生成" :
      (batch ? "新しく" : "候補を") + batchCount.value + "枚生成";
  }
  renderBatch();
  byId("clear").disabled = !promptInput.value;
  byId("count").textContent = text.length + " / " + promptInput.maxLength;
  message("prompt-length",text.length > promptInput.maxLength ? "人物設定を含めて2000文字以内に短くしてください。" : "");
}

function showFourNote() {
  const note = byId("four-note");
  note.hidden = model.value !== "four";
  if (note.hidden) return;
  const target = paintModel();
  const guide = "構図を素早く試せます。気に入った絵はそのまま保存できます。";
  note.textContent = guide + "通常版とは画風が異なります。" + (target
    ? "部分修正は" + target.textContent + "の8ステップです。"
    : "部分修正にはTurbo v1.2bが必要です。");
}

function resetSteps(saved) {
  picker.activate(saved);
  const profile = picker.profile();
  const aesthetic = model.value === "aesthetic";
  const values = profile?.steps ?? (model.value === "four" ? [4] : aesthetic ? [30, 40, 50] : [8, 10, 12]);
  steps.classList.toggle("fixed", values.length === 1);
  steps.classList.toggle("pair", values.length === 2);
  stepChoices.forEach((choice, index) => {
    // 選べない値はキーボード操作でも指定できないようにする。
    const label = choice.parentElement;
    if (index >= values.length) {
      label.remove();
      return;
    }
    if (!label.isConnected) steps.insertBefore(label, byId("four-note"));
    choice.value = values[index];
    choice.nextElementSibling.textContent = values[index];
  });
  stepChoices[0].checked = true;
  byId("cfg").textContent = "CFG " + (profile?.cfg ?? (aesthetic ? 4.5 : 1));
}

function syncModels(models, catalog) {
  // 従来のサーバーがモデル一覧を返さない場合は標準のTurboだけを使う。
  const supported = Array.isArray(models) ? models : ["turbo"];
  const previous = model.value;
  const changed = picker.sync(catalog);
  const options = Array.from(model.options);
  for (const option of options) option.disabled = !supported.includes(option.value);
  // 状態の再確認だけでユーザーが選んだステップ数を戻さない。
  if (!supported.includes(previous)) {
    model.value = options.find(option => !option.disabled)?.value ?? "";
  }
  if (changed || model.value !== previous) {
    resetSteps();
    if (!running && !result) preview();
  }
  showFourNote();
}

function showHandGuide() {
  const guide = handGuides[handGuide.value];
  let description = guide?.description || "";
  if (model.value === "four" && handGuide.value === "cup" && !isAdult()) {
    description += " 4Stepでは取っ手が増えたり、片手が離れたりすることがあります。まず「指定なし」で試し、マグが増えたらシードを変えてみてください。";
  }
  message("hand-description", description);
  handExample.hidden = isAdult() || !guide?.prompt;
}

function syncHandGuides(guides) {
  const selected = handGuide.value;
  handGuides = {};
  handGuide.options.length = 1;
  for (const key of ["cup", "gift"]) {
    const guide = guides?.[key];
    if (!guide?.label) continue;
    handGuides[key] = guide;
    handGuide.add(new Option(guide.label, key));
  }
  byId("hand-settings").hidden = handGuide.options.length === 1;
  handGuide.value = handGuides[selected] ? selected : "none";
  showHandGuide();
}

function showStatus(label, ready, reason = "") {
  available = ready;
  byId("status").textContent = label;
  byId("status").classList.toggle("ready", ready);
  message("reason", reason);
  updateButton();
}

async function checkStatus() {
  if (!pageActive || running || statusRequest) return;
  clearTimeout(pollTimer);
  const request = new AbortController();
  statusRequest = request;
  const timeout = setTimeout(() => request.abort(), 8000);
  try {
    const response = await studioFetch("/api/status", { cache: "no-store", signal: request.signal });
    if (!response.ok) throw new Error();
    const data = await response.json();
    if (statusRequest !== request) return;
    sdxlCharacter = data.sdxl_character === true;
    syncModels(data.models, data.catalog);
    syncHandGuides(data.hand_guides);
    if (data.busy) showStatus("処理中", false, data.message);
    else if (data.ready && !model.value) showStatus("未準備", false, "使用できるモデルがありません。導入状況を確認してください。");
    else if (data.ready) showStatus("準備完了", true);
    else showStatus("準備中", false, data.message);
  } catch {
    if (statusRequest === request) showStatus("再接続中", false, "ローカルサーバーとの接続を確認しています。");
  } finally {
    clearTimeout(timeout);
    if (statusRequest === request) {
      statusRequest = null;
      if (!available) pollTimer = setTimeout(checkStatus, 3000);
    }
  }
}

function closeDetail() {
  const image = detail.querySelector("img");
  if (image) picture.append(image);
  detail.close();
}

function enlarge() {
  const image = picture.querySelector("img");
  if (!image) return;
  detail.append(image);
  detail.showModal();
}

function resetPreview() {
  finishing.close();
  byId("finish-open").hidden = true;
  recipes.close();
  adult.preview(null);
  closeDetail();
  picture.replaceChildren();
  references.update();
  for (const id of ["empty", "progress", "zoom", "download", "timing", "reuse", "compare", "inpaint"]) {
    byId(id).hidden = true;
  }
  byId("download").removeAttribute("href");
  byId("download").removeAttribute("download");
  byId("dimensions").textContent = "";
  byId("reuse").querySelector("span").textContent = "";
  byId("timing").querySelector("span").textContent = "";
  byId("kind").textContent = "プレビュー";
  byId("hint").textContent = "";
}

function emptyPreview(text) {
  byId("empty").hidden = false;
  byId("hint").textContent = text;
}

function retainImages(...extra) {
  session?.retain(result, previousResult, ...extra, ...(batch?.completed ?? []));
}

function renderBatch() {
  batchPanel.render(batch, displayedResult(), running, available);
}

function preview() {
  resetPreview();
  work.render();
  renderBatch();
  const shown = displayedResult();
  retainImages();
  if (!shown && (isAdult() || onPhone || (picker.profile() && picker.profile().family !== "anima"))) {
    emptyPreview("生成した画像がここに表示されます。");
    return;
  }
  if (shown) {
    // 次の設定を変更しても、表示中の絵には実際の生成条件を残す。
    const used = Array.from(model.options).find(option => option.value === shown.model);
    const labels = [];
    const index = batch?.rows.findIndex(row => row.item === shown) ?? -1;
    if (index >= 0) labels.push("候補 " + (index + 1));
    if (isAdult() && shown.number) labels.push("画像 " + String(shown.number).padStart(3, "0"));
    if (previousResult) {
      compare.hidden = false;
      compare.textContent = showingPrevious ? "今回に戻る" : "前回を見る";
      labels.push(showingPrevious ? "前回" : "今回");
    }
    if (shown.original) labels.push("元画像");
    if (shown.restored && !shown.original) labels.push("保存済みの作品");
    if (Number.isFinite(shown.denoise)) labels.push("部分修正 " + shown.denoise.toFixed(2));
    if (shown.reference) labels.push("人物参照 " + Math.round(shown.reference.strength * 100) + "%");
    if (shown.raw_prompt) labels.push("本文のみ");
    if (used && shown.steps) labels.push(used.textContent, shown.steps + "ステップ");
    if (shown.loras?.length) labels.push("LoRA " + shown.loras.length + "件");
    if (shown.quality_tags) labels.push("品質タグあり");
    if (shown.handLabel) labels.push(shown.handLabel);
    byId("kind").textContent = labels.join(" · ") || "生成結果";
    byId("dimensions").textContent = shown.width + " × " + shown.height;
    if (!shown.original && !shown.restored) {
      byId("timing").hidden = false;
      byId("timing").querySelector("span").textContent = shown.seconds.toFixed(2) + " 秒";
      byId("reuse").hidden = false;
      byId("reuse").querySelector("span").textContent = "Seed " + shown.seed;
    }
  }
  // 読み込み済みの画像を再利用し、比較するたびに再取得しない。
  const image = shown?.image || new Image();
  image.onclick = enlarge;
  image.alt = shown ? (shown.original ? "修正前の画像" : "生成したイラスト") : "夕暮れの展望台と赤いスカーフの山岳ガイド";
  function showImage() {
    if (!picture.contains(image)) return;
    image.hidden = false;
    references.update();
    paintButton.hidden = false;
    byId("zoom").hidden = false;
    if (!shown) {
      byId("kind").textContent = "サンプル";
      byId("dimensions").textContent = image.naturalWidth + " × " + image.naturalHeight;
      return;
    }
    const download = byId("download");
    download.href = image.getAttribute("src");
    download.download = shown.filename;
    download.hidden = false;
    recipes.update();
    finishing.update();
  }
  if (shown) {
    if (isAdult()) adult.preview(shown);
    picture.append(image);
    showImage();
    return;
  }
  image.hidden = true;
  image.onload = showImage;
  image.onerror = () => {
    if (!picture.contains(image)) return;
    image.remove();
    emptyPreview("生成した画像がここに表示されます。");
  };
  picture.append(image);
  const samples = {turbo: "/sample.png", int8: "/sample-int8.png", aesthetic: "/sample-aesthetic.png", four: "/sample-four.png"};
  image.src = samples[model.value] || samples.turbo;
}

function clearBatch() {
  comparison.close();
  batch?.close();
  batch = null;
  batchPanel.show(null);
  message("batch-hint", "");
}

function forgetResults() {
  favorites.close();
  drafts.reset();
  translations.reset();
  references.reset();
  expectedReferencePatch = undefined;
  finishing.close();
  fileRequest++;
  restorePanel.close();
  works.clear();
  clearBatch();
  adult.mode(false);
  cancelStudioPng();
  pngInput.value = "";
  painter.close();
  paintSettings = null;
  result = null;
  previousResult = null;
  showingPrevious = false;
  session?.close();
  session = null;
}

function switchMode() {
  // 成人向けでの試行が一般向けのモデル、ステップ数、品質タグ、LoRAを変えないようにする。
  if (isAdult()) generalModel = {...settings(), quality_tags:qualityTags.checked};
  else if (generalModel) {
    if (enabledModel(generalModel.model)) {
      model.value = generalModel.model;
      resetSteps(generalModel);
      editor.elements.steps.value = generalModel.steps;
    } else resetSteps({quality_tags:!!picker.profile()?.quality_tags});
    generalModel = null;
  }
  forgetResults();
  rawPrompt.checked = false;
  byId("draft-open").textContent = isAdult() ? "NSFW選択" : "選択で作成";
  session = createImageSession(editor.elements.mode.value);
  if (isAdult()) adult.mode(true);
  work.mode(!onPhone && !isAdult());
  showFourNote();
  handGuide.value = "none";
  showHandGuide();
  seed.value = "";
  batchCount.value = "1";
  configureSeeds();
  promptInput.value = isAdult() ? "" : samplePrompt;
  byId("example").hidden = isAdult();
  byId("notice").hidden = !isAdult();
  byId("announcement").textContent = "";
  message("error", "");
  preview();
  updateButton();
}

function configureSeeds() {
  const multiple = batchCount.value !== "1";
  seed.inputMode = multiple ? "text" : "numeric";
  seed.title = multiple ? "空欄はランダム、1つなら連番、複数ならカンマ区切り" : "空欄でランダム、数値を入れると固定";
  if (multiple) {
    seed.removeAttribute("maxlength");
    seed.removeAttribute("pattern");
  } else {
    seed.maxLength = 10;
    seed.pattern = "[0-9]{1,10}";
  }
  validateSeed();
}

function validateSeed() {
  let hint = "", problem = "";
  if (batchCount.value !== "1") {
    try {
      const seeds = candidateSeeds(Number(batchCount.value), seed.value);
      hint = seeds ? "生成順　" + seeds.join(" → ") : "空欄はランダム。先頭の値で連番、カンマ区切りで1枚ずつ指定できます。";
      if (batch) hint += "　新しく生成すると候補一覧が入れ替わります。";
    } catch (error) {
      problem = error.message;
    }
  } else if (seed.value && (!/^[0-9]{1,10}$/.test(seed.value) || Number(seed.value) > 4294967295)) {
    problem = "0〜4294967295の整数を1つ入力するか、空欄にしてください。";
  }
  message("batch-hint", problem || hint);
  seed.setCustomValidity(problem);
}

function settings() {
  return {
    mode: editor.elements.mode.value,
    model: model.value, quality_tags: !rawPrompt.checked && qualityTags.checked,
    hand_guide: rawPrompt.checked ? "none" : handGuide.value,
    ...(rawPrompt.checked ? {raw_prompt:true} : {}),
    ...picker.settings(),
    steps: Number(editor.elements.steps.value)
  };
}

function beginJob(label) {
  fileRequest++;
  running = true;
  clearTimeout(pollTimer);
  statusRequest?.abort();
  statusRequest = null;
  editor.querySelector(".modes").disabled = true;
  generate.setAttribute("aria-busy", "true");
  byId("action").textContent = label;
  message("error", "");
  showStatus(label, false);
  byId("announcement").textContent = "";
}

function finishJob() {
  running = false;
  editor.querySelector(".modes").disabled = false;
  generate.removeAttribute("aria-busy");
  if (!pageActive) return;
  work.render();
  showStatus("接続を確認中", false);
  checkStatus();
}

async function requestResult(input, validate, source = null) {
  const owner = session;
  const request = async () => {
    const data = await owner.request(source ? "/api/inpaint" : "/api/generate", input, source?.file);
    return {...data, original:false, handLabel:handGuides[data.hand_guide]?.label, image:null, edit:null};
  };
  if (owner.mode === "general" && !onPhone) return work.measure(!!source, request, validate, source);
  // 成人向けは一般の作品一覧や時間集計に加えない。保存直後に一度だけ番号を振り、
  // 画像の取得に失敗しても一覧や候補から同じPNGを開き直せるようにする。
  const data = await request();
  if (owner !== session) return;
  validate?.(data);
  if (owner.mode === "adult") data.number = adult.remember(data, source);
  await owner.receive(data);
  return data;
}

function selectCandidate(item) {
  if (!item || !batch?.completed.includes(item)) return;
  showWork(item);
}

function showWork(item) {
  if (!pageActive || running || item?.mode !== session.mode || !item.image) return;
  fileRequest++;
  const current = displayedResult();
  if (current === item) return;
  // 単発生成の失敗直後に元の候補へ戻ったとき、自分自身を比較相手にしない。
  previousResult = current || (previousResult !== item ? previousResult : null);
  result = item;
  showingPrevious = false;
  message("error", "");
  preview();
  byId("announcement").textContent = "選んだ画像を表示しました。";
}

function startProgress() {
  byId("progress").hidden = false;
  const start = performance.now();
  byId("elapsed").textContent = "0 秒";
  return setInterval(() => {
    byId("elapsed").textContent = Math.floor((performance.now() - start) / 1000) + " 秒";
  }, 1000);
}

async function runBatch(target, fresh = false) {
  if (!pageActive || running || !available || !batch || batch.mode !== session.mode || document.querySelector("dialog[open]")) return;
  const group = batch;
  if (fresh) {
    previousResult = displayedResult();
    result = null;
    showingPrevious = false;
    retainImages();
  }
  if (!result) resetPreview();
  beginJob("候補を生成中");
  work.render();
  const clock = !result ? startProgress() : null;
  if (matchMedia("(max-width: 820px)").matches) byId("batch-panel").scrollIntoView({block:"center"});
  try {
    const reload = group.mode === "general" && !onPhone ? work.reload : session.receive;
    await group.run(target, requestResult, reload, row => {
      // 最初に開けた候補を表示し、以降の完了や再試行では選択中の絵を保つ。
      if (row.state === "done" && !result) {
        result = row.item;
        preview();
      } else renderBatch();
    });
  } finally {
    clearInterval(clock);
    if (group === batch) {
      if (!result) {
        resetPreview();
        const failed = group.rows.find(row => row.state === "failed");
        if (!failed && group.rows.some(row => row.state === "pending")) {
          emptyPreview("候補の生成を停止しました。未生成の分は一覧から続けられます。");
        } else {
          const advice = group.invalidSettings ? " 入力を直して、生成ボタンをもう一度押してください。" :
            failed?.item ? " 保存済みの画像は「失敗分だけ再試行」で再取得できます。" : "";
          emptyPreview((failed?.error || "候補を表示できませんでした。") + advice);
        }
      }
      retainImages();
      validateSeed();
      finishJob();
    }
  }
}

async function submit(event) {
  event.preventDefault();
  if (!pageActive || generate.disabled || running || document.querySelector("dialog[open]") ||
      (onPhone && !window.mobileAccess?.editing())) return;
  const owner = session;
  const [width, height] = editor.elements.size.value.split("x").map(Number);
  const input = {...settings(), ...references.settings(), prompt:generationText(), width, height};
  if (input.reference && expectedReferencePatch !== undefined) input.expected_lllite = expectedReferencePatch;
  if (batchCount.value !== "1") {
    const next = new CandidateBatch(input, Number(batchCount.value), seed.value);
    clearBatch();
    batch = next;
    batchPanel.show(batch);
    validateSeed();
    return runBatch("pending", true);
  }
  input.seed = seed.value === "" ? null : Number(seed.value);
  beginJob("生成中");
  const before = {result, previousResult, showingPrevious};
  // 直近の成功分を残す。失敗時は前回分を今回の結果として出さない。
  if (result) previousResult = result;
  showingPrevious = false;
  result = null;
  resetPreview();
  retainImages(before.previousResult);
  const clock = startProgress();
  if (matchMedia("(max-width: 820px)").matches) byId("progress").scrollIntoView({block: "center"});
  try {
    const data = await requestResult(input);
    if (owner !== session) return;
    result = data;
    byId("announcement").textContent = "画像を生成しました。";
  } catch (problem) {
    if (problem.cancelledWait && owner === session) {
      ({result, previousResult, showingPrevious} = before);
    }
    if (owner === session) message("error", problem.message);
  } finally {
    clearInterval(clock);
    finishJob();
    if (owner === session) {
      preview();
      if (!byId("error").hidden) byId("error").scrollIntoView({ block: "nearest" });
    }
  }
}

function openEditor(item, image, restored) {
  if (running || !image || !image.naturalWidth || paintDialog.open) return;
  if (!restored && !picker.checkStrength()) return;
  const target = restored ? enabledModel(restored.saved.model) : paintModel();
  if (!target) return message("error", "部分修正用のモデルがありません。");
  message("error", "");
  const options = restored ? {mode:item.mode, model:restored.saved.model, steps:restored.saved.steps,
    quality_tags:restored.saved.quality_tags, hand_guide:restored.saved.hand_guide,
    loras:restored.saved.loras,
    raw_prompt:restored.saved.raw_prompt,
    expected_lllite:restored.saved.lllite} : settings();
  // 通常生成の選択は保ち、部分修正に使う設定だけを表示・送信用に固定する。
  if (options.model === "four") {
    options.model = target.value;
    options.steps = 8;
  }
  paintSettings = options;
  const labels = [isAdult() ? "成人向け" : "一般向け", target.textContent, options.steps + "ステップ"];
  if (restored) labels.push(options.expected_lllite ? "LLLiteあり" : "LLLiteなし");
  if (options.quality_tags) labels.push("品質タグあり");
  if (options.raw_prompt) labels.push("本文のみ");
  if (options.loras?.length) labels.push("LoRA " + options.loras.map(item =>
    picker.loraName(item.id) + " × " + item.strength).join("、"));
  if (options.hand_guide !== "none") labels.push(handGuides[options.hand_guide].label);
  // 過去のPNGに現在入力中の別の文章を自動で当てない。
  const separatePrompt = item.restored || (item.imported && promptInput.value === samplePrompt) ||
    (isAdult() && (item.imported || item.fromList));
  const text = restored ? restored.prompt : separatePrompt ? "" : promptInput.value;
  painter.open(item, image, text, labels.join(" · "),
    restored && {mask:restored.mask, seed:restored.saved.seed, denoise:restored.saved.denoise});
  if (options.mode === "general" && paintDialog.open) work.start();
}

function useEdit(source, data) {
  // 修正前に表示していた原画と選んだ結果だけをスタジオに戻す。
  previousResult = source;
  result = data;
  showingPrevious = false;
  preview();
  byId("announcement").textContent = "修正した画像を別のPNGに保存しました。";
}

async function applyEdit(source, payload, edit, progress) {
  if (running || !available) throw new Error("画像エンジンの準備ができるまでお待ちください。");
  const options = paintSettings;
  const owner = session;
  retainImages(source);
  if (!options || !enabledModel(options.model)) throw new Error("モデルの利用状況が変わりました。部分修正を開き直してください。");
  const strengths = progress ? [0.55, 0.75, 0.95] : [payload.denoise];
  const items = [];
  let fixedSeed = payload.seed;
  beginJob(progress ? "強度を比較中" : "修正中");
  try {
    // 直前の出力を次の入力にせず、最初の原画とマスクを毎回そのまま使う。
    for (const denoise of strengths) {
      if (owner !== session || options.mode !== editor.elements.mode.value) return;
      progress?.(items.length + 1, denoise);
      const data = await requestResult({...options, ...payload, denoise, seed:fixedSeed}, item => {
        if ((fixedSeed != null && item.seed !== fixedSeed) || item.denoise !== denoise) {
          throw new Error("保存した画像のシード値または強度が指定と一致しません。");
        }
        if (item.width !== payload.width || item.height !== payload.height) {
          throw new Error("画像の大きさが原画と一致しません。");
        }
      }, source);
      if (owner !== session || options.mode !== editor.elements.mode.value) return;
      data.edit = {...edit, denoise};
      if (!progress) {
        useEdit(source, data);
        return;
      }
      if (!paintDialog.open) return;
      fixedSeed ??= data.seed;
      items.push(data);
    }
    return {items};
  } catch (problem) {
    if (owner !== session) return;
    if (items.length) {
      return {items, warning: "強度 " + strengths[items.length].toFixed(2) + " で中断しました。" + problem.message};
    }
    if (pageActive && !paintDialog.open) message("error", problem.message);
    throw problem;
  } finally {
    finishJob();
  }
}

paintButton.onclick = () => {
  const image = picture.querySelector("img:not([hidden])");
  if (!image || paintButton.hidden || running) return;
  fileRequest++;
  const url = image.getAttribute("src");
  const item = displayedResult() || {
    original: true, image, url, filename: url.slice(1), width: image.naturalWidth, height: image.naturalHeight
  };
  openEditor(item, image);
};
byId("open-png").onclick = () => pngInput.click();
paintDialog.addEventListener("close", () => {
  if (!running && !paintDialog.open) retainImages();
});
pngInput.onchange = async () => {
  const file = pngInput.files[0];
  pngInput.value = "";
  if (!file || running || !pageActive || paintDialog.open || pngDialog.open) return;
  const request = ++fileRequest;
  const owner = session;
  const current = () => request === fileRequest && owner === session && !paintDialog.open &&
    owner.mode === editor.elements.mode.value;
  if (!await confirmStudioPng(owner.mode) || !current()) return;
  message("error", "");
  try {
    const item = await readStudioPng(file, owner);
    if (!current()) return owner.discard(item.image);
    openEditor(item, item.image);
    if (!paintDialog.open) owner.discard(item.image);
  } catch (problem) {
    if (!current()) return;
    message("error", problem.message);
    byId("error").scrollIntoView({block: "nearest"});
  }
};

byId("works-open").onclick = () => {
  if (!pageActive || running || isAdult() || document.querySelector("dialog[open]")) return;
  fileRequest++;
  works.open(session);
};
editor.addEventListener("submit", submit);
rawPrompt.addEventListener("change", updateButton);
model.addEventListener("change", () => {
  expectedReferencePatch = undefined;
  resetSteps();
  showFourNote();
  showHandGuide();
  updateButton();
  if (!result) preview();
});
editor.querySelector(".modes").addEventListener("change", switchMode);
handGuide.addEventListener("change", showHandGuide);
handExample.onclick = () => {
  const guide = handGuides[handGuide.value];
  if (isAdult() || !guide?.prompt) return;
  promptInput.value = guide.prompt;
  editor.elements.size.value = guide.width + "x" + guide.height;
  updateButton();
  promptInput.focus();
};
promptInput.addEventListener("input", updateButton);
batchCount.onchange = () => { configureSeeds(); updateButton(); };
byId("batch-stop").onclick = () => { batch?.stop(); renderBatch(); };
byId("batch-resume").onclick = () => runBatch("pending");
byId("batch-retry").onclick = () => runBatch("failed");
byId("batch-compare").onclick = () => {
  if (!pageActive || running || !batch || batch.mode !== session.mode || document.querySelector("dialog[open]")) return;
  fileRequest++;
  comparison.open(batch, displayedResult());
};
byId("batch-close").onclick = () => {
  if (running || !batch || (!batch.invalidSettings && batch.completed.length !== batch.rows.length)) return;
  clearBatch();
  validateSeed();
  updateButton();
  preview();
  batchCount.focus({preventScroll:true});
};
seed.addEventListener("input", validateSeed);
byId("random").onclick = () => { seed.value = ""; validateSeed(); seed.focus(); };
byId("reuse").onclick = () => { seed.value = displayedResult().seed; validateSeed(); seed.focus(); seed.select(); };
compare.onclick = () => {
  if (running || !result || !previousResult) return;
  fileRequest++;
  showingPrevious = !showingPrevious;
  preview();
  byId("announcement").textContent = showingPrevious ? "前回の画像を表示しています。" : "今回の画像を表示しています。";
};
byId("clear").onclick = () => { promptInput.value = ""; updateButton(); promptInput.focus(); };
byId("example").onclick = () => { promptInput.value = samplePrompt; updateButton(); promptInput.focus(); };
byId("zoom").onclick = enlarge;
detail.onclick = closeDetail;
detail.oncancel = closeDetail;
document.addEventListener("keydown", event => {
  if (event.isComposing || document.querySelector("dialog[open]") || event.repeat) return;
  if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !generate.disabled) {
    event.preventDefault();
    editor.requestSubmit();
  }
});
document.addEventListener("visibilitychange", () => {
  if (!document.hidden && session) checkStatus();
});
// ページ終了時に失効した画像参照は、ブラウザーの戻る操作でも再利用しない。
window.addEventListener("pageshow", event => {
  if (event.persisted) window.location.reload();
});
window.addEventListener("pagehide", () => {
  pageActive = false;
  work.mode(false);
  clearTimeout(pollTimer);
  statusRequest?.abort();
  statusRequest = null;
  editor.reset();
  forgetResults();
  resetPreview();
});
editor.reset();
function startStudio() {
  switchMode();
  checkStatus();
}
if (onPhone) window.mobileAccess.start(startStudio);
else startStudio();
