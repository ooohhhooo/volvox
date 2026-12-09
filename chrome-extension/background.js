// 把 content.js 收集到的数据发给本机 Agent 面板。只连 127.0.0.1。
importScripts('config.js');   // 由 install.sh 生成，内含本机令牌 AGENT_PANEL_TOKEN

chrome.runtime.onMessage.addListener((msg, sender) => {
  if (!msg || msg.type !== 'google-usage') return;
  const body = JSON.stringify({...msg.data, time: Date.now() / 1000});
  fetch('http://127.0.0.1:8790/api/google', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'X-Agent-Panel-Token': AGENT_PANEL_TOKEN},
    body,
  }).then(r => r.json()).then(res => {
    // ✓ = 读到数字；… = 连上了但页面上还没出现数字；! = 连不上面板
    chrome.storage?.local?.set?.({last: {site: msg.data.site, credits: msg.data.credits, ok: !!res.ok, at: Date.now()}});
    chrome.action.setBadgeText({text: res.ok ? '✓' : '…'});
    chrome.action.setBadgeBackgroundColor({color: res.ok ? '#2e9d6f' : '#8a8a8a'});
  }).catch(() => {
    chrome.storage?.local?.set?.({last: {site: msg.data.site, ok: false, offline: true, at: Date.now()}});
    chrome.action.setBadgeText({text: '!'});
    chrome.action.setBadgeBackgroundColor({color: '#c0392b'});
  });
});
