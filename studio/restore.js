"use strict";

// 条件を選ぶ・差分を確認する・反映する、の順に進む。反映前は原画・マスク・参照画像を取得しない。
function createRestorePanel({beforeOpen, current, apply, modelName, guideName, loraName, isAnima}) {
  const $ = id => document.getElementById(id);
  const dialog = $("restore-dialog");
  const file = $("restore-file");
  const inspect = $("restore-inspect");
  const submit = $("restore-apply");
  const status = $("restore-status");
  const error = $("restore-error");
  const values = $("restore-values");
  const report = $("restore-report");
  let owner = null;
  let controller = null;
  let checked = null;

  function reset() {
    controller?.abort();
    controller = checked = null;
    report.hidden = submit.hidden = error.hidden = true;
    values.replaceChildren();
    for (const key of ["restore-kind","restore-warnings","restore-note","restore-error",
      "restore-apply","restore-status"]) $(key).textContent = "";
    file.disabled = false;
    inspect.disabled = !file.files.length;
    const selected = file.files[0];
    $("restore-filename").toggleAttribute("data-selected", !!selected);
    $("restore-filename").textContent = !selected ? "JSONを選ぶ" :
      selected.name === "conditions.json" ? "conditions.json" : "指定外のファイル";
  }

  function close() {
    owner = null;
    file.value = "";
    reset();
    $("restore-intro").textContent = $("restore-path").textContent = "";
    dialog.close();
  }

  function line(label, now, saved) {
    const row = values.insertRow();
    const header = document.createElement("th");
    header.scope = "row";
    header.textContent = label;
    row.append(header);
    row.insertCell().textContent = now;
    row.insertCell().textContent = saved;
    if (String(now) !== String(saved)) row.className = "changed";
  }

  function show(data, doc) {
    const now = current();
    const saved = data.settings;
    const edit = data.operation === "inpaint";
    const tags = on => on ? "あり" : "なし";
    $("restore-kind").textContent = (edit ? "部分修正" : saved.reference ? "人物参照" : "生成") + "　" +
      doc.saved_at.slice(0,19).replace("T"," ") + " 保存";
    line("モデル",modelName(now.model),modelName(saved.model));
    const lora = item => item ? loraName(item.id) + " × " + item.strength : "なし";
    const count = Math.max(now.loras?.length ?? 0, saved.loras?.length ?? 0);
    for (let i = 0; i < count; i++) {
      line("LoRA " + (i + 1), lora(now.loras?.[i]), lora(saved.loras?.[i]));
    }
    line("ステップ数",now.steps,saved.steps);
    if (now.raw_prompt || saved.raw_prompt) {
      const method = raw => raw ? "本文のみ" : "区分タグを追加";
      line("プロンプト",method(now.raw_prompt),method(saved.raw_prompt));
    }
    if (!edit && (now.reference || saved.reference)) {
      line("人物参照",recipeReferenceLabel(now.reference),recipeReferenceLabel(saved.reference));
      const percent = n => Math.round(n * 100) + "%";
      const frame = item => item.reference?.placement === "character" && isAnima(item.model) ? null : item.reference;
      if (frame(now) || frame(saved)) {
        const center = ref => ref ? percent(ref.x) + "、" + percent(ref.y) : "—";
        const size = ref => ref ? percent(ref.rx * 2) + " × " + percent(ref.ry * 2) : "—";
        line("枠の中心",center(frame(now)),center(frame(saved)));
        line("枠の大きさ",size(frame(now)),size(frame(saved)));
      }
    }
    line("品質タグ",tags(now.quality_tags),tags(saved.quality_tags));
    line("手元の指定",guideName(now.hand_guide),guideName(saved.hand_guide));
    line("サイズ",now.size.replace("x"," × "),saved.width + " × " + saved.height);
    line("シード値",now.seed || "ランダム",saved.seed);
    if (!edit && now.count !== "1") line("生成枚数",now.count + "枚","1枚");
    const same = data.prompt_included && doc.prompt === now.prompt;
    line("本文",now.prompt ? "入力あり" : "空欄",
      !data.prompt_included ? "未保存" : same ? "入力あり" : "異なる本文");
    if (edit) line("修正強度","—",saved.denoise);
    if (saved.reference?.placement === "character") {
      const adapter = item => item.reference?.placement !== "character" ? "—" :
        isAnima(item.model) ? "Anima Reference Adapter v2 r64" : "IP-Adapter Plus Face（SDXL）";
      line("アダプター",adapter(now),adapter(saved));
    } else if (edit || saved.reference) line("修正パッチ","—",saved.lllite ? "LLLiteあり" : "なし");
    if (edit) line("選択範囲","—",doc.edit.selected_pixels.toLocaleString("ja-JP") + " 画素");
    const warnings = data.warnings.slice();
    if (saved.reference) warnings.push("保存した参照画像を読み込みます。現在の参照画像は置き換わります。");
    else if (!edit && now.reference) warnings.push("現在の参照画像を解除します。");
    if (saved.reference?.placement === "character" && data.prompt_included) {
      warnings.push("人物の特徴や顔の向きなど、追加した指定は本文の一部として復元します。");
    }
    if (!data.prompt_included) warnings.push("本文が未保存です。復元先の本文は空欄になるため、入力し直してください。");
    $("restore-warnings").textContent = warnings.join("\n");
    $("restore-note").textContent = data.issues.length
      ? "不足や不一致を解消して、もう一度照合してください。"
      : (edit ? "生成欄を残し、部分修正の画面にだけ反映します。" :
                "生成欄の設定と本文を置き換えます。画像は自動生成されません。") +
        "シード値だけでは同じ絵を再現できません。";
    status.textContent = data.issues.length ? "" :
      "モデルの版・SHA-256" + (edit ? "と原画・マスク" : saved.reference ? "と参照画像" : "") +
      "を照合しました。現在の生成欄との差を色で示します。";
    error.textContent = data.issues.join("\n");
    error.hidden = !data.issues.length;
    submit.textContent = edit ? "原画とマスクを表示して修正を再開" :
      data.prompt_included ? "本文と生成条件を復元" : "本文を空にして生成条件を復元";
    submit.hidden = !!data.issues.length;
    report.hidden = false;
  }

  function active(signal) {
    return !signal.aborted && dialog.open && owner;
  }

  async function run(action) {
    if (!owner || file.disabled || !dialog.open) return;
    controller = new AbortController();
    const {signal} = controller;
    file.disabled = inspect.disabled = submit.disabled = true;
    error.hidden = true;
    status.textContent = "モデルと保存ファイルを照合中…";
    try {
      await action(signal);
    } catch (problem) {
      if (!active(signal)) return;
      checked = null;
      report.hidden = submit.hidden = true;
      status.textContent = "";
      error.hidden = false;
      error.textContent = problem.message;
    } finally {
      if (controller?.signal === signal) {
        file.disabled = inspect.disabled = submit.disabled = false;
        controller = null;
      }
    }
  }

  inspect.onclick = () => {
    if (file.disabled || !file.files.length) return;
    reset();
    run(async signal => {
      const selected = file.files[0];
      if (selected.name !== "conditions.json" || !selected.size || selected.size > 32768) {
        throw new Error("保存したconditions.jsonをそのまま選んでください。");
      }
      let doc, digest;
      try {
        const raw = await selected.arrayBuffer();
        doc = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(raw));
        digest = await studioPngHash(raw);
      } catch {
        throw new Error("保存したJSONを読み取れません。元のファイルを確認してください。");
      }
      if (!active(signal)) return;
      if (doc?.mode !== owner.mode || typeof doc.saved_at !== "string") {
        throw new Error("現在の区分で保存した制作条件を選んでください。");
      }
      const stamp = doc.saved_at.slice(0,19).replace(/[-:]/g,"").replace("T","-");
      const data = await owner.restore({stamp,digest}, signal);
      if (!active(signal)) return;
      if (!data.issues.length && !/^[a-f0-9]{32}$/.test(data.ticket)) {
        throw new Error("もう一度照合してください。");
      }
      show(data, doc);
      checked = data;
    });
  };

  submit.onclick = () => run(async signal => {
    if (!checked?.ticket) throw new Error("もう一度照合してください。");
    const session = owner;
    const data = await session.restore({ticket:checked.ticket}, signal);
    if (!active(signal)) return;
    if (data.operation !== checked.operation || JSON.stringify(data.settings) !== JSON.stringify(checked.settings) ||
        data.issues.length || data.prompt_included !== checked.prompt_included ||
        typeof data.prompt !== "string" || !!data.prompt !== data.prompt_included) {
      throw new Error("制作条件が変わりました。もう一度照合してください。");
    }
    let source, mask, opened = false;
    try {
      if (data.operation === "inpaint") {
        const png = (name, encoded) => new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))],
          name, {type:"image/png"});
        const original = png("source.png",data.source);
        source = await readStudioPng(original,session);
        source.file = original;
        if (!active(signal)) return;
        mask = await session.decode(png("mask.png",data.mask));
        if (!active(signal)) return;
      }
      apply(session, data, source, mask);
      opened = true;
      close();
      if (!source) $("prompt").focus();
    } finally {
      session.discard(mask);
      if (!opened) session.discard(source?.image);
    }
  });

  file.onchange = reset;
  $("restore-open").onclick = () => {
    const session = beforeOpen();
    if (!session) return;
    owner = session;
    $("restore-intro").textContent = (owner.mode === "adult" ? "成人向け" : "一般向け") +
      "の conditions.json を選びます。本文と画像は復元するまで表示しません。";
    $("restore-path").textContent = "output/conditions/" + owner.mode + "/日時-識別子/";
    dialog.showModal();
  };
  dialog.oncancel = event => { event.preventDefault(); close(); };
  $("restore-close").onclick = close;
  return {close};
}
