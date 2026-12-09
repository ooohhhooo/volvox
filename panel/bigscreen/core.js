// Volvox 调度大屏 · 全息大脑核心（Three.js）
// 真实人脑表面（fsaverage5 pial）→ 粒子 + 极细线框；脑回亮、脑沟暗；三家分脑区：Claude 额叶 / Codex 顶叶 / Gemini 枕叶
// 活动：任务在跑的脑区会不断「放电」——表面扩散的光波 + 沿内部神经束飞行的光点
import * as THREE from 'three';
import { EffectComposer } from './vendor/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from './vendor/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from './vendor/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from './vendor/jsm/postprocessing/OutputPass.js';
import { ShaderPass } from './vendor/jsm/postprocessing/ShaderPass.js';

const LOBE_COL = [new THREE.Color('#FF8A4C'), new THREE.Color('#4FA3FF'), new THREE.Color('#B07CFF'), new THREE.Color('#E2B55E')]; // Claude / Codex / Gemini / Grok
const ICE = new THREE.Color('#7FDBFF');
const dec = (b64, T) => { const s = atob(b64), u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i); return new T(u.buffer); };

export function createCore(host, opts = {}) {
  const W = () => host.clientWidth, H = () => host.clientHeight;
  const renderer = new THREE.WebGLRenderer({ antialias:true, alpha:true, powerPreference:'high-performance' });
  renderer.setPixelRatio(Math.min(2, devicePixelRatio)); renderer.setSize(W(), H());
  host.appendChild(renderer.domElement);
  const scene = new THREE.Scene(); scene.background = new THREE.Color(opts.bg || '#040A16');
  const camera = new THREE.PerspectiveCamera(30, W() / H(), 1, 2000); camera.position.set(0, 18, opts.dist || 560); camera.lookAt(0, 0, 0);
  const brain = new THREE.Group(); scene.add(brain);

  // ---- 读网格：RAS → three（x 右, y 上, z 朝前）
  const verts = [], sulc = [], faces = [], offs = [];
  let base = 0;
  for (const side of ['left', 'right']) {
    const B = window.BRAIN[side], v = dec(B.v, Float32Array), f = dec(B.f, Int32Array), s = dec(B.s, Float32Array);
    const gap = side === 'left' ? -2.2 : 2.2;                         // 两半球之间留一道纵裂
    for (let i = 0; i < v.length; i += 3) verts.push(v[i] + gap, v[i + 2], -v[i + 1]);
    for (let i = 0; i < s.length; i++) sulc.push(s[i]);
    for (let i = 0; i < f.length; i++) faces.push(f[i] + base);
    base += v.length / 3;
  }
  // 居中
  const n = verts.length / 3, c = [0, 0, 0];
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) c[k] += verts[i * 3 + k] / n;
  for (let i = 0; i < n; i++) for (let k = 0; k < 3; k++) verts[i * 3 + k] -= c[k];
  // 法线
  const nrm = new Float32Array(n * 3);
  for (let i = 0; i < faces.length; i += 3) { const [a, b, d] = [faces[i], faces[i + 1], faces[i + 2]];
    const A = new THREE.Vector3(...verts.slice(a * 3, a * 3 + 3)), Bv = new THREE.Vector3(...verts.slice(b * 3, b * 3 + 3)), D = new THREE.Vector3(...verts.slice(d * 3, d * 3 + 3));
    const N = Bv.clone().sub(A).cross(D.clone().sub(A)); for (const j of [a, b, d]) { nrm[j * 3] += N.x; nrm[j * 3 + 1] += N.y; nrm[j * 3 + 2] += N.z; } }
  for (let i = 0; i < n; i++) { const l = Math.hypot(nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2]) || 1; nrm[i * 3] /= l; nrm[i * 3 + 1] /= l; nrm[i * 3 + 2] /= l; }
  // 脑区：z 前后（前 = 额叶 Claude，后 = 枕叶 Gemini，中间偏上 = 顶叶 Codex）
  const lobe = new Float32Array(n);
  for (let i = 0; i < n; i++) { const y = verts[i * 3 + 1], z = verts[i * 3 + 2]; lobe[i] = z < -22 ? 0 : z > 42 ? 2 : (y > 2 ? 1 : (y < -10 ? 3 : (z < 12 ? 0 : 2))); }   // 前=额叶 Claude，上=顶叶 Codex，后=枕叶 Gemini，两侧下方=颞叶 Grok

  // ---- 粒子：顶点 + 三角面内随机采样，加密到约 6 万点
  const P = [], PN = [], PS = [], PL = [], PR = [];
  const push = (x, y, z, nx, ny, nz, s, l) => { P.push(x, y, z); PN.push(nx, ny, nz); PS.push(s); PL.push(l); PR.push(Math.random()); };
  for (let i = 0; i < n; i++) push(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2], nrm[i * 3], nrm[i * 3 + 1], nrm[i * 3 + 2], sulc[i], lobe[i]);
  for (let i = 0; i < faces.length; i += 3) { if (Math.random() > .95) continue; const t = [faces[i], faces[i + 1], faces[i + 2]];
    let u = Math.random(), v = Math.random(); if (u + v > 1) { u = 1 - u; v = 1 - v; } const w = 1 - u - v, ws = [u, v, w];
    const g = k => ws.reduce((s, ww, j) => s + ww * verts[t[j] * 3 + k], 0), gn = k => ws.reduce((s, ww, j) => s + ww * nrm[t[j] * 3 + k], 0);
    push(g(0), g(1), g(2), gn(0), gn(1), gn(2), ws.reduce((s, ww, j) => s + ww * sulc[t[j]], 0), lobe[t[0]]); }
  const pg = new THREE.BufferGeometry();
  pg.setAttribute('position', new THREE.Float32BufferAttribute(P, 3)); pg.setAttribute('normal', new THREE.Float32BufferAttribute(PN, 3));
  pg.setAttribute('sulc', new THREE.Float32BufferAttribute(PS, 1)); pg.setAttribute('lobe', new THREE.Float32BufferAttribute(PL, 1)); pg.setAttribute('rnd', new THREE.Float32BufferAttribute(PR, 1));

  // 放电波：最多 12 个同时在扩散的光波（中心点 + 起始时间 + 脑区）
  const MAXW = 12, waves = Array.from({ length:MAXW }, () => new THREE.Vector4(0, 0, 0, -99)), waveLobe = new Float32Array(MAXW);
  const uniforms = { uTime:{ value:0 }, uWaves:{ value:waves }, uWaveLobe:{ value:waveLobe }, uLobeCol:{ value:LOBE_COL }, uIce:{ value:ICE },
    uAct:{ value:new THREE.Vector4(.2, .2, .2, .2) }, uPx:{ value:renderer.getPixelRatio() }, uSel:{ value:-1 }, uGain:{ value:1 },
    uInk:{ value:0 }, uInkCol:{ value:new THREE.Color('#1c2433') } };   // uInk=1：浅色主题的「墨线」画法（深色细点 + 正常混合），发光加色在浅底上看不见
  const common = `
    uniform float uTime; uniform vec4 uWaves[${MAXW}]; uniform float uWaveLobe[${MAXW}]; uniform vec3 uLobeCol[4]; uniform vec3 uIce; uniform vec4 uAct; uniform float uSel;
    vec3 lobeCol(float l){ return l < .5 ? uLobeCol[0] : (l < 1.5 ? uLobeCol[1] : (l < 2.5 ? uLobeCol[2] : uLobeCol[3])); }
    float act(float l){ return l < .5 ? uAct.x : (l < 1.5 ? uAct.y : (l < 2.5 ? uAct.z : uAct.w)); }
    float waveAt(vec3 p, out float wl){ float w = 0.; wl = 0.; for (int i = 0; i < ${MAXW}; i++){ float age = uTime - uWaves[i].w; if (age < 0. || age > 2.6) continue;
      float r = age * 52., d = distance(p, uWaves[i].xyz), ring = exp(-pow((d - r) / 7., 2.)) * (1. - age / 2.6); if (ring > w){ w = ring; wl = uWaveLobe[i]; } } return w; }`;
  const pMat = new THREE.ShaderMaterial({ uniforms, transparent:true, depthWrite:false, blending:THREE.AdditiveBlending,
    vertexShader:`attribute float sulc; attribute float lobe; attribute float rnd; uniform float uPx; uniform float uInk; varying vec3 vCol; varying float vA; varying vec3 vBase; varying vec3 vWc; varying float vW; ${common}
      void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); vec3 N = normalize(normalMatrix * normal); vec3 V = normalize(-mv.xyz);
        float rim = pow(1. - abs(dot(N, V)), 2.2);                    // 轮廓边缘亮（菲涅尔）
        float gyr = clamp(.45 - sulc * .6, 0., 1.);                       // 脑回亮、脑沟暗（对比拉大）
        float depth = clamp((mv.z + 650.) / 220., 0., 1.);              // 前面亮后面暗
        float wl; float w = waveAt(position, wl);
        vec3 base = mix(uIce, lobeCol(lobe), .18 + act(lobe) * .45);
        float sel = uSel < -.5 ? 1. : (abs(lobe - uSel) < .5 ? 1.12 : .72);
        vCol = base * (.13 + gyr * .42 + rim * 1.0) * (.45 + depth * .55) * sel + lobeCol(wl) * w * .85 + vec3(1.) * w * .06;
        vBase = lobeCol(lobe); vWc = lobeCol(wl); vW = w;
        vA = ((.18 + gyr * .26 + rim * .55) * (.45 + depth * .55) * (.75 + .25 * sin(uTime * 1.7 + rnd * 40.)) + w * .8) * .72;
        gl_PointSize = (1.0 + gyr * .7 + rim * 1.1 + w * 2.4) * uPx * (560. / -mv.z) * (uInk > .5 ? 1.2 : 1.);
        gl_Position = projectionMatrix * mv; }`,
    fragmentShader:`uniform float uGain; uniform float uInk; uniform vec3 uInkCol; varying vec3 vCol; varying float vA; varying vec3 vBase; varying vec3 vWc; varying float vW;
      void main(){ vec2 q = gl_PointCoord - .5; float d = length(q); if (d > .5) discard;
        if (uInk > .5) { vec3 c = mix(mix(uInkCol, vBase * .6, .18), vWc * .8, clamp(vW * 1.6, 0., 1.)); gl_FragColor = vec4(c, clamp(vA * 3. + .04, 0., .88) * smoothstep(.5, .2, d)); return; }
        gl_FragColor = vec4(vCol * uGain, vA * smoothstep(.5, .05, d)); }` });
  brain.add(new THREE.Points(pg, pMat));
  // 浅色主题的白色衬底：同一批点画成大而软的白点，叠出一层贴着大脑轮廓的薄雾（没有边框），墨线画在它上面就能从花哨的壁纸里浮出来
  const haloMat = new THREE.ShaderMaterial({ uniforms, transparent:true, depthWrite:false, blending:THREE.NormalBlending,
    vertexShader:`uniform float uPx; varying float vK; void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); vK = clamp((mv.z + 650.) / 220., 0., 1.); gl_PointSize = 9. * uPx * (560. / -mv.z); gl_Position = projectionMatrix * mv; }`,
    fragmentShader:`varying float vK; void main(){ float d = length(gl_PointCoord - .5); if (d > .5) discard; gl_FragColor = vec4(1., 1., 1., .075 * (.5 + vK * .5) * smoothstep(.5, 0., d)); }` });
  const halo = new THREE.Points(pg, haloMat); halo.visible = false; halo.renderOrder = -1; brain.add(halo);

  // ---- 极细线框：只取脑回上的边，像全息扫描线
  const E = [], EC = [];
  for (let i = 0; i < faces.length; i += 3) { if (Math.random() > .22) continue; const a = faces[i], b = faces[i + 1]; const s = (sulc[a] + sulc[b]) / 2; if (s > .2) continue;
    E.push(...verts.slice(a * 3, a * 3 + 3), ...verts.slice(b * 3, b * 3 + 3)); EC.push(lobe[a], lobe[b]); }
  const eg = new THREE.BufferGeometry(); eg.setAttribute('position', new THREE.Float32BufferAttribute(E, 3)); eg.setAttribute('lobe', new THREE.Float32BufferAttribute(EC, 1));
  const eMat = new THREE.ShaderMaterial({ uniforms, transparent:true, depthWrite:false, blending:THREE.AdditiveBlending,
    vertexShader:`attribute float lobe; varying vec3 vCol; varying float vA; ${common}
      void main(){ vec4 mv = modelViewMatrix * vec4(position,1.); float depth = clamp((mv.z + 650.) / 220., 0., 1.); float wl; float w = waveAt(position, wl);
        vCol = mix(uIce, lobeCol(lobe), .4) * .5 + lobeCol(wl) * w * 1.2; vA = (.025 + depth * .035) + w * .3; gl_Position = projectionMatrix * mv; }`,
    fragmentShader:`uniform float uGain; uniform float uInk; uniform vec3 uInkCol; varying vec3 vCol; varying float vA; void main(){ gl_FragColor = uInk > .5 ? vec4(uInkCol, clamp(vA * 6., 0., .7)) : vec4(vCol * uGain, vA); }` });
  brain.add(new THREE.LineSegments(eg, eMat));

  // ---- 内部神经束：脑区之间的曲线（Catmull-Rom），光点沿着飞
  const lobeCenter = l => { const s = [0, 0, 0]; let k = 0; for (let i = 0; i < n; i += 7) if (lobe[i] === l) { s[0] += verts[i * 3]; s[1] += verts[i * 3 + 1]; s[2] += verts[i * 3 + 2]; k++; } return new THREE.Vector3(...s).divideScalar(k); };
  const LC = [0, 1, 2, 3].map(lobeCenter), hub = new THREE.Vector3(0, -6, -6);
  const tracts = [];
  const rndSurf = l => { for (;;) { const i = (Math.random() * n) | 0; if (lobe[i] === l) return new THREE.Vector3(verts[i * 3], verts[i * 3 + 1], verts[i * 3 + 2]).multiplyScalar(.92); } };
  for (let l = 0; l < 4; l++) for (let k = 0; k < 9; k++) {
    const a = rndSurf(l), b = rndSurf((l + 1 + (k % 2)) % 3);
    const m1 = a.clone().lerp(hub, .55).add(new THREE.Vector3((Math.random() - .5) * 30, (Math.random() - .5) * 20, (Math.random() - .5) * 30));
    const m2 = b.clone().lerp(hub, .55).add(new THREE.Vector3((Math.random() - .5) * 30, (Math.random() - .5) * 20, (Math.random() - .5) * 30));
    tracts.push({ curve:new THREE.CatmullRomCurve3([a, m1, m2, b]), l });
  }
  const TP = [], TC = [];
  for (const t of tracts) { const pts = t.curve.getPoints(40); for (let i = 0; i < pts.length - 1; i++) { TP.push(...pts[i].toArray(), ...pts[i + 1].toArray()); const c = LOBE_COL[t.l].clone().lerp(ICE, .5).multiplyScalar(.1); TC.push(...c.toArray(), ...c.toArray()); } }
  const tg = new THREE.BufferGeometry(); tg.setAttribute('position', new THREE.Float32BufferAttribute(TP, 3)); tg.setAttribute('color', new THREE.Float32BufferAttribute(TC, 3));
  const tMat = new THREE.LineBasicMaterial({ vertexColors:true, transparent:true, blending:THREE.AdditiveBlending, depthWrite:false });
  brain.add(new THREE.LineSegments(tg, tMat));
  // 飞行光点（带拖尾）
  const NB = 90, TAIL = 6, bp = new Float32Array(NB * TAIL * 3), bc = new Float32Array(NB * TAIL * 3), bolts = [];
  const bg = new THREE.BufferGeometry(); bg.setAttribute('position', new THREE.BufferAttribute(bp, 3)); bg.setAttribute('color', new THREE.BufferAttribute(bc, 3));
  const glowTex = (() => { const cv = document.createElement('canvas'); cv.width = cv.height = 64; const x = cv.getContext('2d'), gr = x.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, '#fff'); gr.addColorStop(.25, 'rgba(255,255,255,.7)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); x.fillStyle = gr; x.fillRect(0, 0, 64, 64); return new THREE.CanvasTexture(cv); })();
  const bMat = new THREE.PointsMaterial({ size:4.5, map:glowTex, vertexColors:true, transparent:true, blending:THREE.AdditiveBlending, depthWrite:false });
  brain.add(new THREE.Points(bg, bMat));
  const newBolt = (b = {}) => { const ls = [0, 1, 2, 3].filter(l => Math.random() < .15 + uniforms.uAct.value.getComponent(l));
    const pool = tracts.filter(t => !ls.length || ls.includes(t.l)); const t = pool[(Math.random() * pool.length) | 0];
    return Object.assign(b, { t, s:0, v:.25 + Math.random() * .4, dir:Math.random() < .5 }); };
  for (let i = 0; i < NB; i++) { bolts.push(newBolt()); bolts[i].s = Math.random(); }

  // ---- 后期：高阈值辉光，只让放电和光点发光，脑体保持清晰
  const composer = new EffectComposer(renderer); composer.addPass(new RenderPass(scene, camera));
  const bloom = new UnrealBloomPass(new THREE.Vector2(W(), H()), .7, .38, .42); composer.addPass(bloom); composer.addPass(new OutputPass());
  // 主题（壁纸）下：最后一步把「亮度」变成不透明度——黑的地方透明露出壁纸，发光的地方实；辉光画质和深色一样（iframe 里没法用 CSS 混合模式）
  const lumaAlpha = new ShaderPass({ uniforms:{ tDiffuse:{ value:null } },
    vertexShader:`varying vec2 vUv; void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }`,
    fragmentShader:`uniform sampler2D tDiffuse; varying vec2 vUv; void main(){ vec4 c = texture2D(tDiffuse, vUv); float a = clamp(max(c.r, max(c.g, c.b)) * 1.15, 0., 1.); gl_FragColor = vec4(min(c.rgb, vec3(a)), a); }` });
  lumaAlpha.enabled = false; composer.addPass(lumaAlpha);

  // ---- 对外：活跃度、放电、选中脑区、节点屏幕坐标
  let wi = 0;
  const api = {
    renderer, camera, brain,
    setActivity(a) { uniforms.uAct.value.set(a[0] || 0, a[1] || 0, a[2] || 0, a[3] || 0); },
    select(l) { uniforms.uSel.value = l == null ? -1 : l; },
    fire(l) { const p = rndSurf(l).multiplyScalar(1 / .92); waves[wi].set(p.x, p.y, p.z, uniforms.uTime.value); waveLobe[wi] = l; wi = (wi + 1) % MAXW; },
    anchor(l) { brain.updateMatrixWorld(); const p = (LC[l] ? LC[l].clone() : LC[0].clone().add(LC[1]).add(LC[2]).multiplyScalar(1 / 3)).multiplyScalar(.82); brain.localToWorld(p); return p; },   // 没有自己脑区的（第四位 Grok）：连到大脑中部   // 脑区在世界坐标里的位置（给光纤和标注用）
    toScreen(v) { const p = v.clone().project(camera); return [(p.x + 1) / 2 * W(), (1 - p.y) / 2 * H(), p.z]; },
    resize() { renderer.setSize(W(), H()); composer.setSize(W(), H()); camera.aspect = W() / H(); camera.updateProjectionMatrix(); api.place(api._c); },
    _c:null,
    place(c) { api._c = c; if (!c) { camera.clearViewOffset(); return; } camera.setViewOffset(W(), H(), W() / 2 - c[0], H() / 2 - c[1], W(), H()); camera.updateProjectionMatrix(); },
    frame: null,
  };
  // 自动放电：每个脑区按活跃度随机放电
  let fireT = [0, 0, 0, 0];
  const clock = new THREE.Clock();
  function loop() {
    requestAnimationFrame(loop); if (document.hidden || window.__paused) return;
    const dt = Math.min(.05, clock.getDelta()), t = clock.elapsedTime; uniforms.uTime.value = t;
    // 3/4 侧视角缓慢摆动（不整圈转，侧面最像大脑）
    brain.rotation.y = 1.25 + Math.sin(t * .11) * .32; brain.rotation.x = -.12 + Math.sin(t * .07) * .04; brain.position.y = Math.sin(t * .6) * 2.5;
    for (let l = 0; l < 4; l++) { fireT[l] -= dt; const a = uniforms.uAct.value.getComponent(l); if (fireT[l] <= 0) { if (a > .3) api.fire(l); fireT[l] = a > .3 ? .45 + (1 - a) * 1.6 + Math.random() * .6 : 1; } }
    for (let i = 0; i < NB; i++) { const b = bolts[i]; b.s += dt * b.v; if (b.s > 1) newBolt(b), b.s = 0;
      const col = LOBE_COL[b.t.l].clone().lerp(new THREE.Color('#fff'), .35);
      for (let k = 0; k < TAIL; k++) { const s = Math.min(1, Math.max(0, b.s - k * .018)), p = b.t.curve.getPoint(b.dir ? s : 1 - s), j = (i * TAIL + k) * 3, f = (1 - k / TAIL) * Math.sin(Math.PI * b.s);
        bp[j] = p.x; bp[j + 1] = p.y; bp[j + 2] = p.z; bc[j] = col.r * f; bc[j + 1] = col.g * f; bc[j + 2] = col.b * f; } }
    bg.attributes.position.needsUpdate = bg.attributes.color.needsUpdate = true;
    api.frame && api.frame(t, dt);
    if (transparent) renderer.render(scene, camera); else composer.render();
  }
  api.setBg = c => { scene.background = new THREE.Color(c); };
  let transparent = false;
  // 主题（壁纸）下：照常带辉光渲染在纯黑底上，画布用「滤色」叠到壁纸上——黑色消失，只有光加上去，像真的全息投影；画质和深色一样
  api.setTransparent = on => {
    transparent = false;   // 不再走无辉光的透明画法
    scene.background = new THREE.Color(on ? '#000000' : (opts.bg || '#040A16'));
    renderer.setClearColor(0x000000, 1); lumaAlpha.enabled = on;
    uniforms.uGain.value = on ? 1.45 : 1;
    bloom.strength = on ? .95 : .7; bloom.radius = on ? .45 : .38; bloom.threshold = on ? .32 : .42;
  };
  // 深色主题：冰蓝底色往壁纸强调色靠（55% 银白 + 45% 强调色），大脑和壁纸、面板同一个色温；四家放电色不变
  api.setTint = hex => { ICE.set(hex ? new THREE.Color('#DCE8F2').lerp(new THREE.Color(hex), .45) : '#7FDBFF'); };
  // 浅色主题：墨线画法。不走辉光（辉光只会把浅底洗白），透明底直接画；粒子、线框、神经束、光点都改成正常混合的深色 / 角色色
  api.setInk = (on, ink) => {
    uniforms.uInk.value = on ? 1 : 0; if (ink) uniforms.uInkCol.value.set(ink);
    for (const m of [pMat, eMat, tMat, bMat]) { m.blending = on ? THREE.NormalBlending : THREE.AdditiveBlending; m.needsUpdate = true; }
    tMat.opacity = on ? .45 : 1; bMat.size = on ? 6.5 : 4.5; halo.visible = on;
    transparent = on;
    if (on) { scene.background = null; renderer.setClearColor(0x000000, 0); lumaAlpha.enabled = false; }
  };
  // 显卡上下文丢了（系统收回、显卡忙）：大脑会变成一块黑，直接整页重载恢复
  renderer.domElement.addEventListener('webglcontextlost', e => { e.preventDefault(); setTimeout(() => location.reload(), 600); });   // 浅色 / 主题时全息台用深蓝底
  loop();
  addEventListener('resize', () => api.resize());
  return api;
}
