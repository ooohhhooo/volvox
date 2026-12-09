fetch('http://127.0.0.1:8790/health').then(r => r.json()).then(() => {
  chrome.storage.local.get('last', ({last}) => {
    const el = document.getElementById('state');
    if (!last) { el.textContent = '面板已连接，还没读到过 Google 额度。'; el.className = 'ok'; return; }
    const when = new Date(last.at).toLocaleTimeString('zh-CN', {hour12: false});
    const site = last.site === 'flow' ? 'Flow' : 'Gemini';
    if (last.offline) { el.textContent = when + ' 发送失败：连不上本机面板'; el.className = 'bad'; return; }
    el.textContent = last.ok
      ? `${site} · ${when} 已读到${last.credits != null ? '，点数 ' + last.credits : '用量'}`
      : `${site} · ${when} 已连上，页面上还没看到${last.site === 'flow' ? '点数（点开右上角头像）' : '用量（进入 设置 → 用量限制）'}`;
    el.className = last.ok ? 'ok' : 'wait';
  });
}).catch(() => {
  const el = document.getElementById('state');
  el.textContent = '连不上本机面板（后台没在运行）';
  el.className = 'bad';
});
