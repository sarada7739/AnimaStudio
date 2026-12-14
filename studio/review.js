"use strict";

// 座標は画像の幅・高さに対する割合。服そのものの検出ではなく、指定領域の色を手掛かりにする。
const reviewRegion = position => position === "center" ? {x:.34, y:.34, w:.32, h:.40} :
  {x:position === "left" ? .16 : .60, y:.45, w:.24, h:.39};

function reviewHue(r, g, b) {
  const max = Math.max(r,g,b), min = Math.min(r,g,b), chroma = max - min;
  if (max <= 75 && chroma <= 36) return "black";
  if (max >= 186 && chroma <= max * .21) return "white";
  if (max < 60 || chroma < max * .27) return "";
  const segment = max === r ? (g-b)/chroma : max === g ? 2+(b-r)/chroma : 4+(r-g)/chroma;
  const hue = (segment*60 + 360) % 360;
  if (hue < 16 || hue >= 335) return "red";
  if (hue < 44) return "orange";
  if (hue < 76) return "yellow";
  if (hue < 172) return "green";
  if (hue < 252) return "blue";
  return "purple";
}

function reviewCoverage(pixels, color) {
  if (!color || !pixels.length) return null;
  const histogram = {};
  let peak = 0;
  for (let i=0; i<pixels.length; i+=4) {
    const name = reviewHue(pixels[i],pixels[i+1],pixels[i+2]);
    if (!name) continue;
    histogram[name] = (histogram[name] || 0) + 1;
    peak = Math.max(peak,histogram[name]);
  }
  const hits = histogram[color] || 0;
  const share = hits * 4 / pixels.length;
  // 背景に少し見える色や線だけで服色を「一致」としない。
  return {share, found:share >= .1 && hits * 3 >= peak * 2};
}

function reviewImage(image, color, position) {
  const width = image.naturalWidth, height = image.naturalHeight;
  const {x,y,w,h} = reviewRegion(position);
  const sample = document.createElement("canvas");
  sample.width = sample.height = 96;
  const pixels = sample.getContext("2d", {willReadFrequently:true});
  pixels.drawImage(image,x*width,y*height,w*width,h*height,0,0,96,96);
  return reviewCoverage(pixels.getImageData(0,0,96,96).data, color);
}

function reviewResult(goal, answer) {
  const issues = [], pending = [];
  for (const [key, label] of [["people","人数"], ["count","小物"]]) {
    if (key === "count" ? goal.object === "none" : !goal.people) continue;
    if (answer[key] === "") pending.push(label);
    else if (answer[key] !== goal[key]) issues.push(label);
  }
  let correction = null;
  const grade = answer.estimate?.found;
  if (goal.color) {
    if (answer.eye) {
      const agrees = answer.eye === "yes";
      if (grade != null && grade !== agrees) correction = grade ? "見逃し" : "誤警告";
      if (!agrees) issues.push("服色");
    } else if (grade == null) pending.push("服色");
    else if (!grade) issues.push("服色の推定");
  }
  return {issues, pending, correction};
}

function createCandidateReview(select) {
  const $ = id => document.getElementById(id);
  const button = $("batch-review"), dialog = $("review-dialog"), list = $("review-list");
  const controls = {};
  const observations = new Map();
  let batch = null;
  let goal;
  const targets = {people:"",object:"none",count:"1",color:"",position:"center"};
  const colors = {"":"指定なし",...draftFields.hue[1]};
  const props = {...draftFields.object[1],other:"その他"};
  const counts = (unit, seen) => [
    ...(seen ? [["","未確認"]] : []),
    ...Array.from({length:seen ? 6 : 5}, (_,i) => [String(i),i+unit+(i===5 ? "以上" : "")])
  ];
  const populate = (element, choices) => {
    for (const [value,name] of choices) element.add(new Option(name,value));
    return element;
  };
  for (const [key, choices] of Object.entries({
    people:[["","指定なし"],...counts("人",false)], object:Object.entries(props), count:counts("個",false),
    color:Object.entries(colors), position:Object.entries(draftFields.position[1])
  })) {
    const control = controls[key] = populate($("review-" + key), choices);
    control.onchange = () => {
      if (!dialog.open) return;
      goal[key] = control.value;
      for (const entry of observations.values()) {
        if (key === "object") entry.count = "";
        if (key === "color" || key === "position") entry.eye = "";
      }
      render();
    };
  }

  function close() {
    dialog.close();
    list.replaceChildren();
    $("review-tip").hidden = $("review-download").disabled = true;
    $("review-summary").textContent = "";
  }

  function reset(group) {
    close();
    observations.clear();
    button.hidden = true;
    batch = group;
    goal = {...targets};
    // 本文は保持せず、生成時点で日本語入力の文章案と一致していた項目だけを引き継ぐ。
    if (group?.settings) {
      const draft = draftTargets(group.settings.prompt);
      if (draft) {
        goal.people = String(draft.people);
        goal.object = draft.object || "none";
        goal.count = String(draft.count || 1);
        goal.color = draft.color;
        goal.position = draft.people === 2 || group.settings.prompt.includes("on the left") ? "left" :
          group.settings.prompt.includes("on the right") ? "right" : "center";
      }
    }
    for (const [key,control] of Object.entries(controls)) control.value = goal[key];
  }

  function update(done, busy) {
    button.hidden = done < 1;
    button.disabled = busy;
  }

  function paint(canvas, image) {
    const width = image.naturalWidth, height = image.naturalHeight;
    canvas.width = 512;
    canvas.height = Math.round(canvas.width * height / width);
    const ctx = canvas.getContext("2d");
    ctx.drawImage(image,0,0,canvas.width,canvas.height);
    if (!goal.color) return null;
    const {x,y,w,h} = reviewRegion(goal.position);
    // 画面用の枠を判定用の画像には描かない。元のPNGにも変更を加えない。
    ctx.lineWidth = 4;
    ctx.strokeStyle = "#16181d";
    ctx.strokeRect(x*canvas.width,y*canvas.height,w*canvas.width,h*canvas.height);
    ctx.lineWidth = 3;
    ctx.setLineDash([10,6]);
    ctx.strokeStyle = "white";
    ctx.strokeRect(x*canvas.width,y*canvas.height,w*canvas.width,h*canvas.height);
    return reviewImage(image,goal.color,goal.position);
  }

  function results() {
    const mistakes = [];
    let flags = 0, todo = 0;
    const empty = !goal.people && goal.object === "none" && !goal.color;
    for (const [index,answer] of observations) {
      const {issues, pending, correction} = reviewResult(goal, answer);
      const label = issues.length ? "要確認　" + issues.join("・") :
        pending.length ? "未確認　" + pending.join("・") :
        empty ? "条件を選択" :
        goal.color && !answer.eye ? "推定では一致" : "一致";
      const status = $("review-status-" + index);
      status.textContent = label + (correction ? " ／ " + correction + "を訂正" : "");
      status.dataset.state = issues.length ? "issue" : pending.length || empty ? "pending" : "done";
      const thumb = $("batch-list").children[index];
      thumb.dataset.review = issues.length ? "issue" : "";
      thumb.setAttribute("aria-label",thumb.title + (issues.length ? "、" + label : ""));
      if (issues.length) flags++;
      if (pending.length) todo++;
      if (correction) mistakes.push({候補:index+1, 服色:correction});
    }
    $("review-summary").textContent = "要確認 " + flags + "枚　未確認の項目あり " + todo +
      "枚　誤判定 " + mistakes.length + "件";
    $("review-download").disabled = !mistakes.length;
    return mistakes;
  }

  function card(row,index) {
    const title = "候補 " + (index+1);
    const section = document.createElement("section");
    section.dataset.number = index+1;
    const head = document.createElement("div");
    head.className = "row";
    const number = document.createElement("strong");
    number.textContent = title;
    const show = document.createElement("button");
    show.type = "button";
    show.textContent = "プレビューへ";
    show.onclick = () => { close(); select(row.item); };
    head.append(number,show);
    const canvas = document.createElement("canvas");
    canvas.setAttribute("aria-label",title + "の確認画像");
    const state = document.createElement("p");
    state.id = "review-status-" + index;
    section.append(head,canvas,state);
    const answer = observations.get(index) || {people:"",count:"",eye:""};
    answer.estimate = paint(canvas,row.item.image);
    observations.set(index,answer);
    function field(key, text, options) {
      const label = document.createElement("label");
      const select = populate(document.createElement("select"),options);
      select.dataset.field = key;
      select.value = answer[key];
      select.onchange = () => { answer[key] = select.value; results(); };
      label.append(text,select);
      section.append(label);
    }
    if (goal.people) field("people","人数",counts("人",true));
    if (goal.object !== "none") field("count",props[goal.object],counts("個",true));
    if (goal.color) {
      const note = document.createElement("p");
      note.textContent = colors[goal.color] + "の面積 " + (answer.estimate.share * 100).toFixed(1) +
        "% ／ " + (answer.estimate.found ? "主要色" : "主要色ではない");
      section.append(note);
      field("eye","目視",[["","推定を使う"],["yes","服色は一致"],["no","服色が違う"]]);
    }
    return section;
  }

  function render() {
    controls.count.disabled = goal.object === "none";
    controls.position.disabled = !goal.color;
    $("review-tip").hidden = goal.color !== "white";
    list.replaceChildren();
    batch.rows.forEach((row,index) => {
      if (row.state === "done" && row.item?.mode === batch.mode && row.item.image) {
        list.append(card(row,index));
      }
    });
    results();
  }

  button.onclick = () => {
    if (!batch || batch.closed || button.hidden || button.disabled || document.hidden ||
        document.querySelector("dialog[open]") || $("editor").elements.mode.value !== batch.mode) return;
    render();
    dialog.showModal();
    dialog.scrollTop = 0;
  };
  $("review-download").onclick = () => {
    if (!dialog.open) return;
    const mistakes = results();
    if (!mistakes.length) return;
    const link = document.createElement("a");
    const file = new Blob([JSON.stringify(mistakes,null,2)],{type:"application/json"});
    link.href = URL.createObjectURL(file);
    link.download = "服色の誤判定.json";
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href),0);
  };
  $("review-close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  return {reset,update};
}

if (typeof module !== "undefined") module.exports = {reviewHue, reviewRegion, reviewCoverage, reviewResult};
