// 运行在页面自身环境里：只看页面自己收到的 JSON 响应里有没有「积分 / 用量」相关的数字字段，
// 找到就把这几个字段（键名和数字）转交给 content.js。不读请求头、不碰登录令牌。
(() => {
  const KEY = /credit|quota|usage|remaining|limit|balance/i;
  const SKIP = /token|auth|cookie|session|email|name|id$/i;

  function scan(obj, path, out, depth) {
    if (!obj || typeof obj !== 'object' || depth > 6 || out.length > 40) return;
    for (const [k, v] of Object.entries(obj)) {
      const p = path ? path + '.' + k : k;
      if (SKIP.test(k)) continue;
      if ((typeof v === 'number' || (typeof v === 'string' && /^\d+(\.\d+)?$/.test(v))) && KEY.test(p)) {
        out.push([p, Number(v)]);
      } else if (typeof v === 'string' && KEY.test(k) && v.length < 40 && /^\d{4}-\d\d-\d\dT/.test(v)) {
        out.push([p, v]);   // 重置时间
      } else if (typeof v === 'object') {
        scan(v, p, out, depth + 1);
      }
    }
  }

  function report(url, text) {
    if (!text || text.length > 2_000_000) return;
    let data;
    try { data = JSON.parse(text.replace(/^\)\]\}'\s*/, '')); } catch { return; }
    const found = [];
    scan(data, '', found, 0);
    if (found.length) {
      window.postMessage({__agentPanel: true, kind: 'json', url: String(url).split('?')[0], fields: found}, location.origin);
    }
  }

  const origFetch = window.fetch;
  window.fetch = async function (...args) {
    const res = await origFetch.apply(this, args);
    try {
      const url = (args[0] && args[0].url) || String(args[0]);
      if (KEY.test(url) || /credit|quota|usage|user/i.test(url)) {
        res.clone().text().then(t => report(url, t)).catch(() => {});
      }
    } catch {}
    return res;
  };

  const origOpen = XMLHttpRequest.prototype.open;
  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__agentPanelUrl = url;
    return origOpen.call(this, method, url, ...rest);
  };
  const origSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.send = function (...args) {
    this.addEventListener('load', () => {
      try {
        const url = String(this.__agentPanelUrl || '');
        if ((KEY.test(url) || /credit|quota|usage|user/i.test(url)) && typeof this.responseText === 'string') {
          report(url, this.responseText);
        }
      } catch {}
    });
    return origSend.apply(this, args);
  };
})();
