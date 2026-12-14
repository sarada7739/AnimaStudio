"use strict";

// 一覧全体を上書きせず、別タブからの追加・編集と競合しないように1件ずつ保存する。
class FavoritePrompts {
  constructor(mode, storage) {
    if (!["general", "adult"].includes(mode)) throw new Error("生成区分を選んでください。");
    this.prefix = "anima." + mode + ".favorites.v1.";
    this.storage = storage;
  }

  read(key) {
    if (!key?.startsWith(this.prefix)) return null;
    const raw = this.storage.getItem(key);
    let value;
    try { value = JSON.parse(raw); } catch { return null; }
    if (typeof value?.name !== "string" || !value.name.trim() || value.name.length > 80 ||
        typeof value.prompt !== "string" || !value.prompt.trim() || value.prompt.length > 2000 ||
        !Number.isSafeInteger(value.time)) return null;
    return {key, raw, name:value.name, prompt:value.prompt, time:value.time};
  }

  list(query = "") {
    const entries = [];
    const term = query.trim().normalize("NFKC").toLowerCase();
    for (let i = 0; i < this.storage.length; i++) {
      const item = this.read(this.storage.key(i));
      if (item && [item.name, item.prompt].some(s => s.normalize("NFKC").toLowerCase().includes(term))) {
        entries.push(item);
      }
    }
    return entries.sort((a,b) => b.time - a.time || a.name.localeCompare(b.name,"ja"));
  }

  check(item) {
    if (!item || this.read(item.key)?.raw !== item.raw) {
      throw new Error("別のタブで変更されました。一覧から選び直してください。");
    }
  }

  save(name, prompt, previous = null) {
    if (!prompt.trim() || prompt.length > 2000) throw new Error("本文を1〜2000文字で入力してください。");
    name = name.trim() || Array.from(prompt.trim().replace(/\s+/gu," ")).slice(0,30).join("");
    if (name.length > 80) throw new Error("名前は80文字以内で入力してください。");
    if (previous) this.check(previous);
    if (this.list().some(item => item.key !== previous?.key && item.prompt === prompt && item.name === name)) {
      throw new Error("同じ名前と本文が保存されています。");
    }
    const key = previous?.key ?? this.prefix + (crypto.randomUUID ? crypto.randomUUID() : studioRandomKey());
    this.storage.setItem(key, JSON.stringify({name, prompt, time:Date.now()}));
  }

  remove(item) {
    this.check(item);
    this.storage.removeItem(item.key);
  }
}

function createFavoritesPanel(currentMode) {
  const $ = id => document.getElementById(id);
  const dialog = $("favorites-dialog");
  const list = $("favorites-list");
  const search = $("favorites-search");
  const name = $("favorite-name");
  const text = $("favorite-text");
  const save = $("favorite-save");
  const cancel = $("favorite-cancel");
  const status = $("favorite-message");
  let store, input, editing;

  function message(value = "", error = false) {
    status.textContent = value;
    status.hidden = !value;
    status.classList.toggle("problem",error);
  }

  function attempt(action) {
    try { action(); }
    catch (error) {
      message(error instanceof DOMException ? "ブラウザーの保存領域を利用できません。空き容量と設定を確認してください。" :
        error.message, true);
      status.scrollIntoView({block:"nearest"});
    }
  }

  function close() {
    dialog.close();
    store = input = editing = null;
    name.value = text.value = search.value = "";
    list.replaceChildren();
    message();
  }

  function edit(item = null) {
    editing = item;
    name.value = item?.name ?? "";
    text.value = item?.prompt ?? input.value;
    $("favorite-label").textContent = item ? "保存したプロンプトを編集" : "入力中のプロンプト";
    cancel.hidden = !item;
    save.textContent = item ? "更新" : "保存";
    save.disabled = !store || !text.value.trim();
    message();
    if (dialog.open) {
      name.focus({preventScroll:true});
      dialog.scrollTop = 0;
    }
  }

  function card(item) {
    const row = document.createElement("article");
    const title = document.createElement("strong");
    const body = document.createElement("p");
    title.textContent = item.name;
    body.textContent = item.prompt;
    const controls = document.createElement("div");
    function button(label, action, style = "") {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = label;
      element.className = style;
      element.onclick = () => attempt(action);
      controls.append(element);
      return element;
    }
    function actions() {
      controls.replaceChildren();
      button("削除",() => {
        controls.replaceChildren();
        button("削除を確定",() => {
          store.remove(item);
          if (editing?.key === item.key) edit();
          render();
          message("削除しました。");
        }, "danger");
        button("キャンセル",actions).focus();
      });
      button("編集",() => edit(item));
      button("使う",() => {
        store.check(item);
        const target = input;
        close();
        target.value = item.prompt;
        target.dispatchEvent(new Event("input",{bubbles:true}));
        target.focus();
      }, "use");
    }
    actions();
    row.append(title,body,controls);
    return row;
  }

  function render() {
    const entries = store.list(search.value);
    list.replaceChildren(...entries.map(card));
    $("favorites-count").textContent = (search.value.trim() ? "検索結果 " : "保存済み ") + entries.length + "件";
    $("favorites-empty").hidden = entries.length > 0;
    $("favorites-empty").textContent = search.value.trim() ? "一致するお気に入りはありません。" :
      "まだお気に入りがありません。上の欄から保存できます。";
  }

  function open(target) {
    const mode = currentMode();
    if (!mode || dialog.open || target.disabled) return;
    input = target;
    $("favorites-mode").textContent = mode === "general" ? "一般向け" : "成人向け";
    $("favorites-count").textContent = "";
    $("favorites-empty").hidden = true;
    dialog.showModal();
    edit();
    attempt(() => {
      store = new FavoritePrompts(mode, localStorage);
      render();
      save.disabled = !text.value.trim();
    });
  }

  $("favorites-open").onclick = () => open($("prompt"));
  $("paint-favorites-open").onclick = () => open($("inpaint-prompt"));
  $("favorites-close").onclick = close;
  dialog.oncancel = event => { event.preventDefault(); close(); };
  cancel.onclick = () => edit();
  text.oninput = () => { save.disabled = !store || !text.value.trim(); };
  search.oninput = () => { if (store) attempt(render); };
  $("favorite-form").onsubmit = event => {
    event.preventDefault();
    if (!store || save.disabled) return;
    attempt(() => {
      const updated = !!editing;
      store.save(name.value, text.value, editing);
      search.value = "";
      edit();
      render();
      message(updated ? "お気に入りを更新しました。" : "お気に入りに保存しました。");
    });
  };
  window.addEventListener("storage", event => {
    if (store && (event.key === null || event.key.startsWith(store.prefix))) attempt(render);
  });
  return {close};
}

if (typeof module !== "undefined") module.exports = FavoritePrompts;
