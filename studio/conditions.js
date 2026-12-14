"use strict";

function recipeReferenceLabel(ref) {
  if (!ref) return "なし";
  const place = {character:"人物を描き直す", keep:"元の位置", portrait:"上半身", full:"全身"};
  return place[ref.placement] + "・強さ " + Math.round(ref.strength * 100) + "%";
}

// このタブで送信した時点の入力を、表示用参照と同じ寿命で扱う。
// 部分修正の外部PNGは保存時に読み直す。人物参照は元ファイルを持たないため、変換後のPNGを控える。
class RecipeMemory {
  #entries = new Map();

  remember(data, input, file) {
    let recipe = null;
    if (!input) {
      // 作品一覧で再発行された参照。絵と保存先の両方が一致する場合だけ引き継ぐ。
      recipe = [...this.#entries.values()].find(r => r && r.mode === "general" &&
        r.ref === data.work_ref && r.hash === data.image_id) || null;
    } else if (data.can_save_conditions === true && input.mode === data.mode) {
      const external = input.source?.startsWith("data:");
      if (!external || file) {
        const {mode, model, seed, width, height, steps, quality_tags, hand_guide, denoise} = data;
        const loras = (data.loras ?? []).map(({id,strength}) => ({id,strength}));
        recipe = {
          mode, ref:data.work_ref, hash:data.image_id, prompt:input.prompt.trim(),
          mask:input.mask, file:external ? file : null, reference:input.reference?.image,
          summary:{mode,model,seed,width,height,steps,quality_tags,hand_guide,denoise,loras}
        };
        if (data.raw_prompt) recipe.summary.raw_prompt = true;
        if (data.reference) recipe.summary.reference = {...data.reference};
      }
    }
    this.#entries.set(data.url,recipe);
    if (this.#entries.size > 100) this.#entries.delete(this.#entries.keys().next().value);
  }

  summary(url) {
    const value = this.#entries.get(url)?.summary;
    if (!value) return null;
    const view = {...value,loras:value.loras.map(item => ({...item}))};
    if (value.reference) view.reference = {...value.reference};
    return view;
  }

  forget(url) {
    this.#entries.delete(url);
  }

  async payload(url, include) {
    const recipe = this.#entries.get(url);
    if (!recipe || typeof include !== "boolean") throw new Error("このタブに生成時の条件がありません。");
    const data = {mode:recipe.mode, url, include_prompt:include};
    if (include) data.prompt = recipe.prompt;
    if (recipe.mask) data.mask = recipe.mask;
    if (recipe.reference) data.reference = recipe.reference;
    if (recipe.file) {
      data.original = await new Promise((resolve,reject) => {
        const reader = new FileReader();
        reader.onerror = () => reject(new Error("修正時の外部PNGを読み直せません。元ファイルを確認してください。"));
        reader.onload = () => resolve(reader.result);
        reader.readAsDataURL(new Blob([recipe.file], {type:"image/png"}));
      });
    }
    return data;
  }

  clear() { this.#entries.clear(); }
}

function createRecipePanel({current, session, busy, modelName, guideName, loraName}) {
  const $ = id => document.getElementById(id);
  const dialog = $("recipe-dialog");
  const button = $("recipe-open");
  const checkbox = $("recipe-prompt");
  const submit = $("recipe-submit");
  const closeButton = $("recipe-close");
  const values = $("recipe-values");
  const success = $("recipe-success");
  const error = $("recipe-error");
  let target = null;

  function update() {
    const item = current();
    button.hidden = !item?.image || !!item.original || $("download").hidden;
    const known = !button.hidden && session()?.conditions(item.url);
    button.disabled = busy() || !known;
    button.title = known ? "この画像を作った条件を保存します" :
      "このタブに生成時の条件が残っている画像だけ保存できます。";
  }

  function close() {
    target = null;
    dialog.close();
    checkbox.checked = false;
    checkbox.disabled = submit.disabled = closeButton.disabled = false;
    success.hidden = error.hidden = true;
    submit.hidden = $("recipe-warning").hidden = $("recipe-consent").hidden = false;
    for (const id of ["recipe-values","recipe-mode","recipe-kind","recipe-success","recipe-error",
      "recipe-note","recipe-label"]) $(id).replaceChildren();
    submit.textContent = "本文なしで保存";
    button.hidden = true;
  }

  function dismiss() {
    if (!closeButton.disabled) {
      close();
      update();
      if (!button.hidden) button.focus({preventScroll:true});
    }
  }

  function line(label, text) {
    const key = document.createElement("dt");
    const value = document.createElement("dd");
    key.textContent = label;
    value.textContent = text;
    values.append(key,value);
  }

  button.onclick = () => {
    const item = current();
    const owner = session();
    const data = owner?.conditions(item?.url);
    if (busy() || !item?.image || button.hidden || !data || data.mode !== owner.mode ||
        document.querySelector("dialog[open]")) return;
    target = {item, owner};
    const edit = Number.isFinite(data.denoise);
    $("recipe-kind").textContent = edit ? "部分修正の条件" : data.reference ? "人物参照の条件" : "生成の条件";
    $("recipe-mode").textContent = data.mode === "general" ? "一般向け" : "成人向け";
    line("モデル",modelName(data.model));
    data.loras.forEach(({id,strength},index) => line("LoRA " + (index + 1), loraName(id) + " × " + strength));
    line("シード値",data.seed);
    line("画像サイズ",data.width + " × " + data.height);
    line("ステップ数",data.steps);
    if (data.raw_prompt) line("プロンプト","本文のみ");
    if (data.reference) line("人物参照",recipeReferenceLabel(data.reference));
    line("品質タグ",data.quality_tags ? "あり" : "なし");
    line("手元の指定",guideName(data.hand_guide));
    if (edit) line("修正強度",data.denoise.toFixed(2));
    $("recipe-note").textContent = "モデルの版とSHA-256を照合し、output/conditions/" + data.mode +
      "/ に新しいフォルダを作ります。" + (edit ? "修正直前の原画とマスクもPNGで保存します。" : "") +
      (data.reference ? "本文を含めない場合も、生成に使った参照画像全体を reference.png に保存します。" : "") +
      (data.reference?.placement === "character" ? "人物の特徴や顔の向きなど、本文に加えた指定は本文を含める場合だけ保存します。" : "");
    $("recipe-label").textContent = (edit ? "修正時" : "生成時") + "のプロンプト本文も含める";
    checkbox.checked = false;
    dialog.showModal();
  };
  checkbox.onchange = () => { submit.textContent = checkbox.checked ? "本文を含めて保存" : "本文なしで保存"; };
  submit.onclick = async () => {
    const request = target;
    if (!request || !dialog.open || submit.disabled || request.item !== current() ||
        request.owner !== session()) return;
    const include = checkbox.checked;
    error.hidden = true;
    checkbox.disabled = submit.disabled = closeButton.disabled = true;
    submit.textContent = "モデルと画像を照合中…";
    try {
      const path = await request.owner.saveConditions(request.item.url,include);
      if (request !== target) return;
      const location = document.createElement("code");
      location.textContent = "output/" + path;
      success.replaceChildren(include ? "本文を含めて保存しました。" : "本文なしで保存しました。", location);
      success.hidden = false;
      submit.hidden = $("recipe-warning").hidden = $("recipe-consent").hidden = true;
    } catch (problem) {
      if (request !== target) return;
      error.textContent = problem.message;
      error.hidden = false;
    } finally {
      if (request === target) {
        checkbox.checked = false;
        checkbox.disabled = submit.disabled = closeButton.disabled = false;
        submit.textContent = "本文なしで保存";
        closeButton.focus({preventScroll:true});
      }
    }
  };
  dialog.oncancel = event => { event.preventDefault(); dismiss(); };
  closeButton.onclick = dismiss;
  return {close,update};
}

if (typeof module !== "undefined") module.exports = RecipeMemory;
