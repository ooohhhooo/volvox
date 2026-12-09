/* Volvox · 语音
 * Voice.settings()：豆包语音 API Key、语速、念结论 / 念派活回执、whisper 状态。
 * Voice.micButton(getInput)：输入框旁的 🎙：说完自动停（或再点一下），本机 whisper 转成文字填进输入框。
 * Voice.convo：对话模式——你说完自动发出，它回完自动念（只念结论那一两句），念完接着听。
 * Voice.why(kind)：现在为什么用不了（没填豆包 Key / 没装 whisper…）。两个按钮事先变淡、悬停写原因，点了给一个「打开语音设置」的入口，不等点了才报错。
 */
'use strict';

const Voice = {
  waits: {},
  native() { return !!window.webkit?.messageHandlers?.workbench; },
  spoken(token) { const f = this.waits[token]; delete this.waits[token]; f?.(); },
  // 念一段话：v = { name, lang, rate }（不给就用设置里选的）；wait = 念完才返回
  // agent：谁在说（claude / codex / gemini / grok），用她的豆包声音；合成不了退回系统声音
  async say(text, { v, wait, raw, agent } = {}) {
    if (!text) return;
    const cfg = v || (await api('/api/ws/voice').catch(() => ({ config: {} }))).config || {};
    if (!raw) { try { text = (await api('/api/ws/voice', { action: 'text', text, limit: 140 })).text || text; } catch (e) {} }
    if (!this.native()) {
      const url = '/api/ws/voice/tts?' + new URLSearchParams({ text, agent: agent || '' });
      const ok = await new Promise(res => { const a = new Audio(url); this.audio = a; a.onended = () => res(true); a.onerror = () => res(false); a.play().catch(() => res(false)); if (!wait) setTimeout(() => res(true), 50); });
      if (!ok) await api('/api/ws/voice', { action: 'speak', text, plain: true, wait, rate: cfg.rate }).catch(() => {});
      return;
    }
    const token = 'v' + Date.now() + Math.random().toString(36).slice(2, 7);
    this.said.push({ text, t: Date.now() }); this.said = this.said.slice(-8);
    this.speaking = true;
    const done = new Promise(r => { this.waits[token] = r; setTimeout(r, Math.max(8000, text.length * 400 + 4000)); }).then(() => { if (this.lastSay === token) this.speaking = false; });
    this.lastSay = token;
    native('speak', { text, agent: agent || '', rate: +cfg.rate || 1, token });
    if (wait) await done;
  },
  hush() { this.speaking = false; this.audio?.pause(); if (this.native()) native('speakStop', {}); api('/api/ws/voice', { action: 'stop' }).catch(() => {}); },
  /* ---------------- 能不能用：按钮上事先看得出来 ---------------- */
  st: null, stAt: 0, stTry: 0, probing: null,
  // 读一次语音设置（豆包 Key 填没填、whisper 装没装），记下来给各处按钮用；30 秒内不重复读（没读到的话 10 秒后才再试，页面一重画就会调到这里）。读完把页面上的按钮刷一遍
  probe(force) {
    if (this.probing) return this.probing;
    if (!force && (this.st ? Date.now() - this.stAt < 30000 : Date.now() - this.stTry < 10000)) return Promise.resolve(this.st);
    this.stTry = Date.now();
    this.probing = api('/api/ws/voice').then(d => { this.st = { key: !!d.config?.volc_key_set, wh: d.whisper || {} }; this.stAt = Date.now(); }).catch(() => {})
      .then(() => { this.probing = null; this.mark(); return this.st; });
    return this.probing;
  },
  WHY: {
    nokey: '现在用不了：还没填豆包语音的 API Key。在「语音设置」里填上就能用。',
    nowhisper: '现在用不了：在浏览器里说话转文字要用本机的 whisper，这台电脑还没装。装法见「语音设置」。',
    nomodel: '现在用不了：还没有 whisper 的模型文件。在「语音设置」里看怎么放。',
    noffmpeg: '现在用不了：这台电脑还没装 ffmpeg（转换录音格式要用）。装法见「语音设置」。',
    browser: '现在用不了：对话模式只能在 Volvox 应用里用，浏览器里不行。',
  },
  // 为什么用不了（WHY 里的一项；能用返回 ''）。kind：'mic' 按住说话 / 'convo' 对话模式。设置还没读到时不下结论
  // 应用里：听和说都走豆包，只看 Key；浏览器里：按住说话走本机 whisper，对话模式没有
  why(kind) {
    const s = this.st; if (!s) return '';
    if (this.native()) return s.key ? '' : 'nokey';
    if (kind === 'convo') return 'browser';
    return !s.wh.bin ? 'nowhisper' : !s.wh.model_ok ? 'nomodel' : !s.wh.ffmpeg ? 'noffmpeg' : '';
  },
  // 用不了时点了按钮 / 按了快捷键：说原因，带上「打开语音设置」；顺手再读一次设置（也许刚装好）。返回 true = 拦下了
  need(kind) {
    const why = this.why(kind); if (!why) return false;
    this.tell(this.WHY[why], why !== 'browser');
    if (Date.now() - this.stAt > 3000) this.probe(true);
    return true;
  },
  // 一条带按钮的提示（toast() 只能放文字，这里照它的样子拼一条，停久一点）；同一句 4 秒内不重复弹
  tell(text, settings) {
    if (this.told?.text === text && Date.now() - this.told.at < 4000) return;
    this.told = { text, at: Date.now() };
    if (!settings) return toast(text, 'err');
    const t = h('div', { class: 'toast err', style: { pointerEvents: 'auto', display: 'flex', alignItems: 'center', gap: '12px', maxWidth: '540px' } }, h('span', { style: { color: 'var(--ink)' } }, text),
      h('button', { class: 'btn', style: { flex: 'none', whiteSpace: 'nowrap' }, onclick: () => { t.remove(); this.settings(); } }, '打开语音设置'));
    $('#toasts').append(t);
    requestAnimationFrame(() => t.classList.add('in'));
    setTimeout(() => { t.classList.remove('in'); setTimeout(() => t.remove(), 300); }, 7000);
  },
  // 把页面上的「按住说话」「对话模式」按钮刷成能用 / 不能用的样子
  mark() {
    for (const m of this.mics) m.sync?.();
    $$('.vc-convo').forEach(b => this.convo.paintOff(b));
  },

  /* ---------------- 设置 ---------------- */
  async settings() {
    let d;
    try { d = await api('/api/ws/voice'); } catch (e) { toast('读不到语音设置：' + e.message, 'err'); return; }
    const cfg = { ...d.config };
    const ov = $('#overlay');
    ov.classList.add('on');
    const save = async patch => { Object.assign(cfg, patch); try { await api('/api/ws/voice', { action: 'config', config: patch }); return true; } catch (e) { toast(e.message, 'err'); return false; } };
    let wh = d.whisper;
    const close = () => { ov.classList.remove('on'); this.probe(true); };   // 关掉时重读一次：刚填了 Key / 指了模型，外面的按钮马上变成能用
    const inApp = this.native();
    // 本机 whisper 这一行：只有在浏览器里打开时才用得到（应用里用豆包）。所以在应用里没装不标红、不摆安装命令，只说一句不装也行
    const whOk = wh => wh.bin && wh.model_ok && wh.ffmpeg;
    const whLine = wh => whOk(wh) ? '✓ 能用' : !wh.bin ? '✗ 这台电脑还没装 whisper' : !wh.model_ok ? '✗ 还没有模型文件' : '✗ 这台电脑还没装 ffmpeg';
    const whHelp = wh => !wh.bin ? '装法：打开「终端」，粘贴 brew install whisper-cpp 回车（要先装好 Homebrew）；装完还要下载一个模型文件'
      : !wh.model_ok ? '模型文件要另外下载：在 huggingface.co/ggerganov/whisper.cpp 下载 ggml-large-v3-turbo-q5_0.bin（约 570MB），放进 ~/Library/Application Support/Volvox/models/ 就会自动找到；放在别处就把位置填在下面'
        : '装法：打开「终端」，粘贴 brew install ffmpeg 回车（转换录音格式要用）';
    const draw = () => ov.replaceChildren(h('div', { class: 'q-box st vc' },
      h('div', { class: 'cp-h' }, h('b', {}, '语音'), h('span', {}, '提醒用什么声音念、念多少；说话转文字（用豆包时会把要念的文字、你的录音发到豆包（字节跳动）的语音服务；用本机 whisper 时不上传）')),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '声音'), h('em', {}, '豆包语音合成 3.0：谁说话就用谁的声音（菜单栏提醒、对话模式都是）；合成不了时用系统声音')),
        h('div', { class: 'vc-list' }, ...(cfg.roles || []).map(r => h('div', { class: 'vc-row' },
          h('div', { class: 'vc-pick' }, h('b', {}, r.name), h('em', {}, r.label + ' · ' + r.instruction)),
          h('button', { class: 'btn ghost', onclick: () => this.say(r.sample, { agent: r.agent, raw: true }) }, '▶ 试听')))),
        h('div', { class: 'vc-volc' },
          h('input', { class: 'np-input', type: 'password', style: { gridColumn: '1 / 3' }, placeholder: cfg.volc_key_set ? 'API Key（已填，留空不改）' : '豆包语音 API Key（申请后粘贴到这里，回车保存）',
            onchange: e => { const v = e.target.value.trim(); if (v) save({ volc_key: v }).then(ok => { if (!ok) return; cfg.volc_key_set = true; toast('存好了', 'ok'); this.probe(true); draw(); }); } }),
          h('em', { class: 'vc-tip' }, cfg.volc_key_set ? '✓ 已填好' : '还没填 · 只存在这台 Mac 上'),
          // 去哪申请、填什么：以前这里只写了作者自己那个 Key 的名字，别人看不懂
          cfg.volc_key_set ? null : h('em', { class: 'vc-tip', style: { gridColumn: '1 / -1', lineHeight: '1.7' } }, '去哪申请：登录火山引擎控制台（console.volcengine.com），进「豆包语音」，开通语音合成和语音识别，再到「API Key 管理」新建一个 Key（名字随便起），把那串 Key 粘贴到上面。用多少算多少，费用记在你自己的火山引擎账号上。不填也行：提醒会改用系统自带的声音，只是在 Volvox 应用里「按住说话」「对话模式」用不了。'))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '语速'), h('em', {}, `${Number(cfg.rate).toFixed(1)} 倍`)),
        h('input', { type: 'range', min: '0.7', max: '1.6', step: '0.1', value: cfg.rate, class: 'vc-rate', oninput: e => { cfg.rate = +e.target.value; e.target.closest('.st-sec').querySelector('em').textContent = `${cfg.rate.toFixed(1)} 倍`; }, onchange: e => save({ rate: +e.target.value }) })),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '念给你听'), h('em', {}, '菜单栏右键菜单里的「语音提醒」是总开关')),
        ...[['readout_replies', '做完一轮时，把结论的第一句也念出来', '比如「Claude 本轮做完了：首页改好了，按钮换成了橙色」'],
          ['readout_dispatch', '派出去的活做完时，念一句回执', '比如「Codex 派活做完了：脚本写好了，测试都通过」']].map(([k, n, tip]) =>
          h('label', { class: 'vc-tg' }, h('input', { type: 'checkbox', checked: !!cfg[k], onchange: e => save({ [k]: e.target.checked }) }), h('span', {}, n), h('em', {}, tip)))),
      h('div', { class: 'st-sec' }, h('div', { class: 'st-h' }, h('b', {}, '说话转文字'), h('em', {}, '输入框旁的「按住说话」。在 Volvox 应用里：录音实时上传到豆包（字节跳动）的语音识别服务转文字（要填上面的 API Key）；在普通浏览器里打开时：用本机 whisper，录音不上传，用的时候才启动，5 分钟不用自动关（省内存）')),
        h('div', { class: 'vc-wh ' + (cfg.volc_key_set ? 'ok' : inApp ? 'bad' : '') }, h('em', {}, '在 Volvox 应用里（豆包）：'), cfg.volc_key_set ? '✓ 能用' : '✗ 先填上面的豆包语音 API Key'),
        h('div', { class: 'vc-wh ' + (whOk(wh) ? 'ok' : inApp ? '' : 'bad') }, h('em', {}, '在浏览器里（本机 whisper）：'), whLine(wh), h('em', {}, wh.running ? '（正在运行）' : '')),
        whOk(wh) ? null : h('em', { class: 'vc-tip', style: { lineHeight: '1.7' } }, inApp ? '只有在普通浏览器里打开 Volvox 时才用得到它，在应用里不装也行。' : whHelp(wh)),
        h('input', { class: 'np-input', value: cfg.model || '', title: 'whisper 模型文件（ggml-*.bin）的完整路径', placeholder: 'whisper 模型文件的位置（留空 = 自动找）',
          onchange: async e => { if (!await save({ model: e.target.value.trim() })) return; try { const r = await api('/api/ws/voice'); wh = r.whisper; cfg.model = r.config.model; } catch (er) {} this.probe(true); draw(); } })),
      h('div', { class: 'q-foot' }, h('span', { style: { flex: 1 } }), h('button', { class: 'btn', onclick: close }, '完成'))),
      h('div', { class: 'q-bg', onclick: close }));
    draw();
  },

  /* ---------------- 听：豆包流式识别，边说边出字 ---------------- */
  lis: {},
  heard(token, text, final, err) {
    const l = this.lis[token]; if (!l) return;
    if (text) l.partial?.(text);
    if (final) { delete this.lis[token]; l.done(text || '', err || ''); }
  },
  level(token, lv) { this.lis[token]?.level?.(lv); },
  asrEvt(token, kind, text) { const l = this.lis[token]; if (!l) return; if (kind === 'start') l.onStart?.(); if (kind === 'utter') l.onUtter?.(text); },
  dlog(msg) { try { if (this.native()) native('asrLog', { msg: String(msg) }); } catch (e) {} },
  errText(err) {
    if (err === 'nokey') { if (this.st) { this.st.key = false; this.mark(); } return this.WHY.nokey; }   // 提示由 fail() 弹，带「打开语音设置」
    if (err === 'mic') return '没有麦克风权限：系统设置 → 隐私与安全性 → 麦克风，打开 Volvox';
    return '语音识别出错：' + String(err).replace(/^(asr|net):/, '');
  },
  // 识别 / 录音出错时的提示：缺配置的那几种带上「打开语音设置」
  fail(er) { const m = er?.message || String(er); Object.values(this.WHY).includes(m) ? this.tell(m, m !== this.WHY.browser) : toast(m, 'err'); },
  // o.mode：'ptt'（按住说话）/ 'convo'（对话模式，一直听、每说完一句回调 onUtter）
  async listen(o = {}) {
    if (this.native()) {
      const token = 'L' + Date.now() + Math.random().toString(36).slice(2, 6);
      let stoppedR, resR;
      const stopped = new Promise(r => { stoppedR = r; });
      const result = new Promise(r => { resR = r; });
      this.lis[token] = { partial: o.onPartial, level: o.onLevel, onStart: o.onStart, onUtter: o.onUtter, done: (text, err) => { stoppedR(); resR({ text, err }); } };
      native('asr', { token, mode: o.mode || 'ptt' });
      const r = await Promise.race([result, new Promise(res => setTimeout(() => res(null), 300))]);
      if (r && r.err && !r.text) throw new Error(this.errText(r.err));
      return { stop: () => native('asrStop', {}), stopped, result: result.then(x => { if (x.err && !x.text && x.err !== 'replaced') throw new Error(this.errText(x.err)); return x.text; }) };
    }
    return this.record(o);
  },
  /* ---------------- 录音 + whisper（浏览器里 / 本机识别用不了时）：说完自动停 ---------------- */
  async record({ onLevel, onSpeech, maxMs = 60000, silenceMs = 1400, waitMs = 9000 } = {}) {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    const mime = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'].find(m => window.MediaRecorder?.isTypeSupported?.(m)) || '';
    const rec = new MediaRecorder(stream, mime ? { mimeType: mime } : {});
    const chunks = [];
    rec.ondataavailable = e => e.data.size && chunks.push(e.data);
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    try { if (ac.state !== 'running') await ac.resume(); } catch (e) {}   // 音频处理默认可能是暂停的：不恢复就一直听不到声音
    const an = ac.createAnalyser(); an.fftSize = 1024;
    ac.createMediaStreamSource(stream).connect(an);
    const buf = new Uint8Array(an.fftSize);
    let spoke = false, quietSince = 0;
    const t0 = Date.now();
    const done = new Promise(res => { rec.onstop = () => res(); });
    const stop = () => { if (rec.state === 'recording') rec.stop(); };
    const tick = () => {
      if (rec.state !== 'recording') return;
      an.getByteTimeDomainData(buf);
      let sum = 0; for (const x of buf) sum += (x - 128) ** 2;
      const lv = Math.sqrt(sum / buf.length) / 64;    // 0～1 左右
      onLevel?.(lv);
      const now = Date.now();
      if (lv > 0.08) { if (!spoke) onSpeech?.(); spoke = true; quietSince = 0; }
      else if (spoke) { quietSince = quietSince || now; if (now - quietSince > silenceMs) return stop(); }
      if (!spoke && now - t0 > waitMs) return stop();   // 一直没说话
      if (now - t0 > maxMs) return stop();
      requestAnimationFrame(tick);
    };
    rec.start(250);
    requestAnimationFrame(tick);
    const ctl = { stop, spoke: () => spoke, stopped: done, result: (async () => {
      await done;
      stream.getTracks().forEach(t => t.stop()); ac.close().catch(() => {});
      if (!spoke || !chunks.length) return '';
      const blob = new Blob(chunks, { type: rec.mimeType || mime || 'audio/webm' });
      const b64 = await new Promise(r => { const fr = new FileReader(); fr.onload = () => r(String(fr.result).split(',')[1] || ''); fr.readAsDataURL(blob); });
      return (await api('/api/ws/voice', { action: 'transcribe', b64, mime: blob.type })).text || '';
    })() };
    return ctl;
  },

  /* ---------------- 输入框旁的 🎙：按住说话，松开发送（也可以按住右边的 ⌥ 键）---------------- */
  mics: [],
  micButton(getInput, opts = {}) {
    const TIP = '按住说话，松开发送（点一下 = 说完自动发送）；说的时候字会出现在输入框里。按住时拖出按钮或按 Esc = 取消。快捷键：单独按住 ⌥ 键说话，松开发送';
    const btn = h('button', { class: (opts.cls || 'hub-tool-btn') + ' vc-mic', title: TIP }, icon('mic'), h('span', { class: 'vc-l' }, '按住说话'));
    // 用不了（没填豆包 Key / 没装 whisper）：按钮变淡，悬停写原因；设置读到 / 改了以后 Voice.mark() 会再调一次
    const sync = () => { const why = Voice.why('mic'); btn.classList.toggle('vc-off', !!why); btn.title = why ? Voice.WHY[why] : TIP; };
    sync(); this.probe();
    const lbl = t => { const l = btn.querySelector('.vc-l'); if (l) l.textContent = t; };
    let starting = null, active = false, cancel = false, head = '', tail = '', pressAt = 0, tap = false, tapTimer = null;
    const reset = () => { tap = false; clearTimeout(tapTimer); btn.classList.remove('on', 'cancel'); lbl('按住说话'); btn.style.removeProperty('--lv'); };
    const live = text => { const i = getInput(); if (!i) return; i.value = head + text + tail; i.setSelectionRange(head.length + text.length, head.length + text.length); i.dispatchEvent(new Event('input')); };
    const begin = () => {
      if (active || Voice.convo.on) return;
      if (Voice.need('mic')) return;   // 用不了：说原因、给设置入口，不开始录
      active = true; cancel = false;
      const i = getInput(); i?.focus();
      const at = i ? (i.selectionStart ?? i.value.length) : 0;
      head = i ? i.value.slice(0, at) : ''; tail = i ? i.value.slice(i.selectionEnd ?? at) : '';
      if (head && !/\s$/.test(head)) head += ' ';
      btn.classList.add('on'); lbl('在听 · 松开发送');
      starting = this.listen({ mode: 'ptt', onLevel: lv => btn.style.setProperty('--lv', Math.min(1, lv * 3)), onPartial: t => { clearTimeout(tapTimer); live(t); },
        onUtter: () => { if (tap) finish(); } })   // 点一下模式：说完一句就自动发
        .catch(er => { Voice.fail(er); active = false; reset(); return null; });
    };
    const finish = async () => {
      if (!active) return;
      active = false;
      lbl('识别中…');
      const cur = await starting; if (!cur) return;
      cur.stop();
      let text = '';
      try { text = await Promise.race([cur.result, new Promise((_, rej) => setTimeout(() => rej(new Error('识别没有回应（6 秒）：网络或豆包服务有问题，再试一次')), 6000))]); } catch (er) { toast(er.message, 'err'); }
      reset();
      const i = getInput();
      if (cancel) { if (i) { i.value = head.replace(/ $/, '') + tail; i.dispatchEvent(new Event('input')); } toast('取消了', 'ok'); return; }
      if (!text.trim()) { toast('没听清，再说一次？', 'err'); return; }
      live(text);
      if (i) i.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));   // 松开就发出去
    };
    const setCancel = c => { if (!active) return; cancel = c; btn.classList.toggle('cancel', c); lbl(c ? '松开取消' : '在听 · 松开发送'); };
    btn.addEventListener('pointerdown', e => {
      if (e.button !== 0) return; e.preventDefault();
      if (tap && active) { tap = false; finish(); return; }   // 点一下模式里再点 = 现在就发
      btn.setPointerCapture(e.pointerId); pressAt = Date.now(); begin();
    });
    btn.addEventListener('pointermove', e => { if (!active) return; const r = btn.getBoundingClientRect(); setCancel(e.clientX < r.left - 40 || e.clientX > r.right + 40 || e.clientY < r.top - 50 || e.clientY > r.bottom + 40); });
    btn.addEventListener('pointerup', () => {
      if (!active || tap) return;
      if (Date.now() - pressAt < 450) {   // 只是点了一下：改成「说完自动发送」
        tap = true; lbl('在听 · 说完自动发送（再点 = 现在发）');
        tapTimer = setTimeout(() => { if (tap && active) { setCancel(true); finish(); } }, 10000);   // 10 秒没开口就算了
        return;
      }
      finish();
    });
    btn.addEventListener('pointercancel', () => { setCancel(true); finish(); });
    btn.addEventListener('click', e => { e.preventDefault(); e.stopPropagation(); });
    const ctl = { btn, getInput, begin, finish, setCancel, sync, isActive: () => active, born: Date.now() };
    // 每次重绘都会新建话筒按钮：先把已经不在页面上的旧按钮摘掉，不然它们会把整页旧对话（DOM + 消息）一直留在内存里。
    // 刚建好、还没插进页面的（同一次渲染里先建后插）给 5 秒宽限；正在说话的不动。
    const now = Date.now();
    this.mics = this.mics.filter(m => m.btn.isConnected || m.isActive() || now - m.born < 5000);
    this.mics.push(ctl);
    if (!this.keyWired) {   // 键盘：按住右 ⌥ 说话，松开发送；按住时按 Esc 取消
      this.keyWired = true;
      const pick = () => { this.mics = this.mics.filter(m => m.btn.isConnected); return this.mics.find(m => m.getInput() === document.activeElement) || this.mics.find(m => m.btn.offsetParent); };
      // 应用发来的右 ⌥ 按下 / 松开
      this.hotkey = down => {
        this.dlog('hotkey ' + down + ' mics=' + this.mics.filter(m => m.btn.isConnected).length + ' convo=' + this.convo.on);
        if (down) { if (this.keyMic?.isActive()) return; const m = pick(); if (m) { this.keyMic = m; m.begin(); } else toast('先打开一个有输入框的页面（总调度或任务）', 'err'); }
        else if (this.keyMic) { this.keyMic.finish(); this.keyMic = null; }
      };
      document.addEventListener('keydown', e => {
        if (e.code === 'AltRight' && !e.repeat) { const m = pick(); if (m) { e.preventDefault(); this.keyMic = m; m.begin(); } }
        else if (e.key === 'Escape' && this.keyMic?.isActive()) { e.preventDefault(); e.stopPropagation(); this.keyMic.setCancel(true); this.keyMic.finish(); this.keyMic = null; }
      }, true);
      document.addEventListener('keyup', e => { if (e.code === 'AltRight' && this.keyMic) { e.preventDefault(); this.keyMic.finish(); this.keyMic = null; } }, true);
      window.addEventListener('blur', () => { if (this.keyMic) { this.keyMic.finish(); this.keyMic = null; } });
    }
    return btn;
  },

  // 念的时候记下念了什么：对话模式里麦克风若收到自己的声音，用它来认出是回声
  said: [],
  echo(text) {
    const n = s => String(s || '').replace(/[\s\p{P}\p{S}]/gu, '').toLowerCase();
    const t = n(text); if (!t) return true;
    if (t.length < 2) return !!this.speaking;   // 它在念时，一个字多半是回声 / 杂音
    const recent = this.said.filter(x => Date.now() - x.t < 30000).map(x => n(x.text)).join('|');
    if (!recent) return false;
    const probe = t.slice(0, Math.min(6, t.length));
    return recent.includes(probe) || (t.length >= 4 && recent.includes(t.slice(-4)));
  },

  /* ---------------- 对话模式：像打电话。一直在听，你说完一句就发出去；它在念的时候你一开口它就停 ---------------- */
  convo: {
    on: false, state: '', bar: null, rec: null, hub: false, seq: 0, busy: false,
    TIP: '对话模式：像打电话一样，直接说话；说完一句它就去做，做完念给你听；它在念的时候你开口它就停下来听你。按 Esc 或说「结束对话」挂断',
    button(hub) {
      const b = h('button', { class: 'hub-tool-btn vc-convo' + (this.on ? ' on' : ''), title: this.TIP,
        onclick: e => { e.preventDefault(); if (this.on) return this.end(); if (Voice.need('convo')) return; this.start(hub); } }, ...this.btnKids());
      this.paintOff(b); Voice.probe();
      return b;
    },
    // 用不了（没填豆包 Key / 在浏览器里）：按钮变淡，悬停写原因；正在通话时不管
    paintOff(b) { const why = this.on ? '' : Voice.why('convo'); b.classList.toggle('vc-off', !!why); b.title = why ? Voice.WHY[why] : this.TIP; },
    btnKids() { return [icon(this.on ? 'stop' : 'headset'), h('span', {}, this.on ? '挂断' : '对话模式')];
    },
    who() { return this.hub === 'direct' ? Direct.agent() : this.hub ? Hub.agent() : (this.ctx().term?.agent || 'claude'); },
    ctx() {
      if (this.hub === 'direct') { const t = Direct.cur(); return { t, term: Direct.term() }; }
      if (this.hub) { const t = Hub.hub(); return { t, term: Hub.term() }; }
      const t = TM.get(S.cur[S.project]); return { t, term: t && (Chat.liveTerm(t)) };
    },
    show(state, extra) {
      this.state = state;
      const label = { listen: '在听你说', wait: '它在做 · 你可以接着说', speak: '在念 · 开口就能打断', idle: '' }[state] || state;
      if (!this.bar || !this.bar.isConnected) {
        this.bar = h('div', { class: 'vc-bar' });
        document.body.append(this.bar);
      }
      this.bar.replaceChildren(h('i', { class: 'vc-dot ' + state }), h('span', {}, label), extra ? h('em', {}, extra) : null, h('span', { style: { flex: 1 } }),
        state === 'speak' ? h('button', { class: 'btn ghost', onclick: () => { Voice.hush(); this.show(this.busy ? 'wait' : 'listen'); } }, '跳过') : null,
        h('button', { class: 'btn', onclick: () => this.end() }, '挂断'));
    },
    async start(hub) {
      if (!Voice.native()) { toast('对话模式要在 Volvox 应用里用', 'err'); return; }
      this.hub = hub === 'direct' ? 'direct' : !!hub; this.on = true; this.busy = false; this.lastSpeech = Date.now();
      this.esc = e => { if (e.key === 'Escape') this.end(); };
      document.addEventListener('keydown', this.esc);
      this.refreshButtons();
      this.show('listen');
      this.idle = setInterval(() => {   // 两分钟没说话、它也没在做事：自动挂断（识别按听的时长计费）
        if (this.on && !this.busy && !Voice.speaking && Date.now() - this.lastSpeech > 120000) {
          Voice.say('一会儿没听到你说话，我先挂了。', { raw: true, agent: this.who() }); this.end();
        }
      }, 10000);
      this.openMic();
    },
    async openMic() {
      if (!this.on) return;
      try {
        this.rec = await Voice.listen({ mode: 'convo',
          onLevel: lv => this.bar?.style.setProperty('--lv', Math.min(1, lv * 3)),
          onPartial: t => this.partial(t), onUtter: t => this.utter(t) });
        this.rec.stopped.then(() => { this.rec = null; if (this.on) setTimeout(() => this.openMic(), 600); });   // 断了自动重连
      } catch (e) { Voice.fail(e); this.end(); }
    },
    partial(t) {
      if (!this.on || Voice.echo(t)) return;
      this.lastSpeech = Date.now();
      if (Voice.speaking) Voice.hush();   // 你一开口它就停
      this.show('listen', t);
    },
    async utter(text) {
      Voice.dlog('utter ' + text + (Voice.echo(text) ? ' (当回声跳过)' : ''));
      if (!this.on || Voice.echo(text)) return;
      this.lastSpeech = Date.now();
      if (/^(结束|退出|关闭|挂断)(对话|对话模式|吧)?[。！.!]?$/.test(text.trim())) { this.end(); return; }
      Voice.hush();
      const seq = ++this.seq, sentAt = Date.now() / 1000, who = this.who();
      const before = this.ctx();
      if (before.term?.session_id) api('/api/ws/voice', { action: 'convo', tid: tidOf(before.term), on: true }).catch(() => {});
      if (!this.busy) Voice.say(['好，我去看看。', '收到。', '好的，稍等。', '明白，马上做。'][Math.floor(Math.random() * 4)], { raw: true, agent: who });
      this.busy = true;
      this.show('wait', '「' + TM.short(text, 30) + '」');
      try {
        if (this.hub === 'direct') await Direct.send(text);
        else if (this.hub) {
          for (let i = 0; i < 40 && Hub.sending; i++) await new Promise(r => setTimeout(r, 250));   // 上一句还在发：等它发完
          await Hub.send(text);
        } else await Dispatch.send(text);
        Voice.dlog('sent ' + text);
      } catch (e) { Voice.dlog('send error ' + e.message); toast('没发出去：' + e.message, 'err'); }
      const reply = await this.waitReply(sentAt, seq);
      if (!this.on || seq !== this.seq) return;   // 你又说了新的：旧回复不念
      this.busy = false;
      if (reply) { this.show('speak'); await Voice.say(reply, { wait: true, agent: who }); }
      if (this.on && seq === this.seq && !this.busy) this.show('listen');
    },
    end() {
      if (!this.on) return;
      Voice.dlog('convo end');
      this.on = false; this.seq++;
      clearInterval(this.idle);
      this.rec?.stop();
      Voice.hush();
      const { term } = this.ctx();
      if (term?.session_id) api('/api/ws/voice', { action: 'convo', tid: tidOf(term), on: false }).catch(() => {});
      document.removeEventListener('keydown', this.esc);
      this.bar?.remove(); this.bar = null;
      this.refreshButtons();
    },
    refreshButtons() { $$('.vc-convo').forEach(b => { b.classList.toggle('on', this.on); b.replaceChildren(...this.btnKids()); this.paintOff(b); }); },
    async waitReply(sentAt, seq) {
      const t0 = Date.now();
      let saidWait = false, lastNote = Date.now(), notes = 0;
      while (this.on && seq === this.seq && Date.now() - t0 < 15 * 60 * 1000) {
        await new Promise(r => setTimeout(r, 1500));
        const { t, term } = this.ctx();
        if (!t || !term) continue;
        if (term.session_id) api('/api/ws/voice', { action: 'convo', tid: tidOf(term), on: true }).catch(() => {});
        const st = termStatus(term).cls;
        if (st === 'wait' && !saidWait) { saidWait = true; Voice.say('它在等你批准一步操作，看一下屏幕。', { raw: true, agent: this.who() }); continue; }
        if (st === 'run' && Date.now() - lastNote > 30000 && notes < 3 && !Voice.speaking) {   // 干活中隔一阵报一下进度
          lastNote = Date.now(); notes++;
          const doing = termStatus(term).doing;
          Voice.say(doing ? `还在做，正在${String(doing).replace(/^正在/, '').slice(0, 20)}。` : '还在做，稍等。', { raw: true, agent: this.who() });
          if (this.state !== 'listen') this.show('wait', doing ? '正在：' + doing : '');
        }
        if (st !== 'idle') continue;
        const tid = Chat.tidOf(term) || t.tg;
        if (!tid) continue;
        try {
          const msgs = (await api('/api/tasks/' + encodeURIComponent(tid) + '/messages')).messages || [];
          const last = msgs[msgs.length - 1];
          if (last?.role === 'assistant' && (last.t || 0) >= sentAt - 2 && last.text) return Chat.clean(last.text);
        } catch (e) {}
      }
      return '';
    },
  },
};

// 应用（Swift）通过 window.Voice 回调识别结果 / 音量 / 念完了：const 不会挂到 window 上，要显式挂
window.Voice = Voice;
