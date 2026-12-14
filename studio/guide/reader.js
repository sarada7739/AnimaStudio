"use strict";

const $ = id => document.getElementById(id);
const sections = Array.from(document.querySelectorAll(".sheet"));
const links = document.querySelectorAll("nav a");

function position() {
  let current = sections.findLastIndex(section => section.getBoundingClientRect().top <= innerHeight * .32);
  if (scrollY + innerHeight >= document.documentElement.scrollHeight-2) current=sections.length-1;
  links.forEach((link,i) => {
    if (i===Math.max(0,current)) link.setAttribute("aria-current","location");
    else link.removeAttribute("aria-current");
  });
}
window.addEventListener("scroll",position,{passive:true});
window.addEventListener("resize",position);
window.addEventListener("load",position);
position();
$("print").onclick=()=>window.print();

let timer;
for (const button of document.querySelectorAll(".copyline button")) {
  button.onclick=async()=>{
    const content=button.previousElementSibling;
    let notice;
    try {
      await navigator.clipboard.writeText(content.textContent);
      notice=content.lang==="en" ? "例文をコピーしました。修正用プロンプトに貼り付けてください。" :
        content.lang==="ja" ? "例文をコピーしました。「日本語から変換」の「描きたい場面」に貼り付けてください。" :
        "場所をコピーしました。起動ファイルのフォルダで Ctrl ＋ L、Ctrl ＋ V、Enter の順に押します。";
    } catch {
      // ローカルファイルで自動コピーが使えないときは、対象の文字列だけ選択する。
      const range=document.createRange();
      range.selectNodeContents(content);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
      notice="文字を選択しました。Ctrl ＋ C でコピーしてください。";
    }
    $("notice").textContent=notice;
    clearTimeout(timer);
    timer=setTimeout(()=>{$("notice").textContent="";},4700);
  };
}

const viewer=$("lightbox");
const pane=viewer.querySelector(".pan");
let target;
function zoom(on) {
  pane.classList.toggle("large",on);
  $("zoom").textContent=on ? "全体を見る" : "原寸で見る";
  $("zoom").setAttribute("aria-pressed",String(on));
  pane.scrollTo(0,0);
}
for (const img of document.querySelectorAll("figure img")) {
  img.tabIndex=0;
  img.setAttribute("role","button");
  img.setAttribute("aria-haspopup","dialog");
  img.setAttribute("aria-label","拡大する　"+img.alt);
  img.onclick=()=>{
    target=img;
    $("big").src=img.src;
    $("big").alt=img.alt;
    viewer.querySelector("p").textContent=img.alt;
    zoom(false);
    viewer.showModal();
  };
  img.onkeydown=e=>{
    if (e.key==="Enter" || e.key===" ") {
      e.preventDefault();
      img.click();
    }
  };
}
$("zoom").onclick=()=>zoom(!pane.classList.contains("large"));
$("dismiss").onclick=()=>viewer.close();
viewer.addEventListener("close",()=>{ $("big").removeAttribute("src"); target?.focus({preventScroll:true}); });
viewer.onclick=e=>{ if(e.target===viewer)viewer.close(); };
