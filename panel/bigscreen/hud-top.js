// 全站统一顶栏：Logo + 三个主标签 + 页内状态 + 2~3 个 KPI + 全局工具（找文件 ⌘P / 中·EN / 外观 浅·深·游戏风）+ 时钟
window.renderTop = function () {
  const top = document.getElementById('top'); if (!top) return;
  const tab = document.body.dataset.tab || 'work', K = window.TOP_KPI || [], st = window.TOP_STATE || '';
  const T = [['work', '工作台', '⌘1'], ['tasks', '全部任务', '⌘2'], ['quota', '额度', '⌘3']];
  top.innerHTML = `<div class="brand"><svg width="28" height="28" viewBox="0 0 100 100"><circle cx="50" cy="50" r="10.2" fill="#FF7A4A"/><g fill="none" stroke-linecap="round"><path d="M70 47 A20 20 0 0 0 39 33" stroke="#FFB08A" stroke-width="9"/><path d="M75 65 A29 29 0 0 1 31 71" stroke="#8DB0FF" stroke-width="10"/><path d="M28 81 A38 38 0 0 1 61 13" stroke="#C2B5FF" stroke-width="11"/></g></svg><b>VOLVOX</b></div>
    <div class="tabs">${T.map(([k, n, s]) => `<a class="${k === tab ? 'on' : ''}">${n}<small>${s}</small></a>`).join('')}</div>${st}
    <div class="kp">${K.map(([v, n, c]) => `<div><b class="${c || ''}">${v}</b><span>${n}</span></div>`).join('')}</div>
    <div class="tools"><span class="find">找文件<small>⌘P</small></span><span class="seg3"><span class="on">中</span><span>EN</span></span><span class="seg3" title="外观"><span>浅色</span><span>深色</span><span class="on">游戏风</span></span></div>
    <div class="clock">${new Date().toLocaleTimeString('zh-CN', { hour12:false })}</div>`;
};
if (!window.TOP_MANUAL) window.renderTop();
