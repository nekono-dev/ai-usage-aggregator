// グラフを横になぞって選ぶ操作。リアルタイム表示とモデル別推移で共用する。
const SCRUB_PX = 4; // これより横に動いたら、タップではなくなぞる操作とみなす

// root 内の selector に一致するグラフで受ける。start(グラフ) はなぞり始め、
// move(グラフ, 横位置) は動くたび、end(グラフ) はなぞり終わりに呼ぶ。
// 触れているグラフを差し替えると操作が途切れるため、pressed() が真の間は
// 呼び出し側で描き直しを待つこと
export function mountScrub(root, selector, { start, move, end }) {
  let press = null;
  let dragged = false;
  root.addEventListener("pointerdown", (e) => {
    if (!e.isPrimary) return;
    dragged = false;
    const chart = e.target.closest(selector);
    if (e.button !== 0 || !chart) return;
    press = { id: e.pointerId, x: e.clientX, y: e.clientY, chart, active: false };
  });
  // グラフの外へ指がはみ出しても追えるよう window で受ける
  window.addEventListener("pointermove", (e) => {
    if (!press || e.pointerId !== press.id) return;
    if (!press.active) {
      const dx = Math.abs(e.clientX - press.x);
      if (dx < SCRUB_PX || dx < Math.abs(e.clientY - press.y)) return;
      press.active = dragged = true;
      start(press.chart);
    }
    move(press.chart, e.clientX);
  });
  for (const type of ["pointerup", "pointercancel"]) {
    window.addEventListener(type, (e) => {
      if (e.pointerId !== press?.id) return;
      const { active, chart } = press;
      press = null;
      if (active) end(chart);
    });
  }
  return {
    pressed: () => press !== null,
    dragged: () => dragged, // 直後の click をタップとして扱わないための印
  };
}

// 内訳を差し替え、選択中の指標（利用量／金額）だけを見せる
export function setDetail(box, html) {
  box.innerHTML = html;
  box.querySelectorAll("[data-total],[data-bars]").forEach((el) => {
    el.hidden = (el.dataset.total ?? el.dataset.bars) !== window.curMetric;
  });
  window.relayoutBars();
}

// なぞっている間に内訳の行数が減ってページが縮み、グラフが指の下で動くのを
// 防ぐ。余白と枠を含む高さ同士で比べ、なぞるたびに伸びないようにする
export function holdHeight(box) {
  box.style.boxSizing = "border-box";
  box.style.minHeight = `${box.offsetHeight}px`;
}

export function releaseHeight(box) {
  box.style.boxSizing = box.style.minHeight = "";
}
