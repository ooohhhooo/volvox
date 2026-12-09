// 精密 FUI 层（2D 画布）：倾斜刻度环、全息投影底座、光锥。画在大脑前后两层，保证线条锐利不被辉光糊掉。
export function createFUI(back, front) {
  const gb = back.getContext('2d'), gf = front.getContext('2d');
  let W, H, D;
  const size = () => { D = Math.min(2, devicePixelRatio); W = back.clientWidth; H = back.clientHeight;
    for (const c of [back, front]) { c.width = W * D; c.height = H * D; } gb.setTransform(D, 0, 0, D, 0, 0); gf.setTransform(D, 0, 0, D, 0, 0); };
  size(); addEventListener('resize', size);
  let CY = '111,231,255', FLAT = false;   // FLAT：浅色主题，线条不加发光（发光在浅底上只会糊）
  // 倾斜的椭圆环：返回点
  const ell = (cx, cy, rx, ry, rot, a) => [cx + Math.cos(a) * rx * Math.cos(rot) - Math.sin(a) * ry * Math.sin(rot), cy + Math.cos(a) * rx * Math.sin(rot) + Math.sin(a) * ry * Math.cos(rot)];
  function ring(g, cx, cy, rx, ry, rot, t, o, half) {
    // half: 'back' 只画后半圈，'front' 只画前半圈（制造环绕大脑的穿插感）
    const inHalf = a => { const s = Math.sin(a); return half === 'back' ? s < 0 : s >= 0; };
    g.lineWidth = 1.2; g.strokeStyle = `rgba(${CY},${.55 * o})`;
    g.beginPath(); let pen = false;
    for (let i = 0; i <= 240; i++) { const a = i / 240 * Math.PI * 2; if (!inHalf(a)) { pen = false; continue; } const [x, y] = ell(cx, cy, rx, ry, rot, a); pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; }
    g.stroke();
    // 刻度：每 5°，15° 长一点
    for (let i = 0; i < 72; i++) { const a = i / 72 * Math.PI * 2 + t * .05; if (!inHalf(a)) continue;
      const [x1, y1] = ell(cx, cy, rx, ry, rot, a), [x2, y2] = ell(cx, cy, rx * (i % 3 ? 1.018 : 1.045), ry * (i % 3 ? 1.018 : 1.045), rot, a);
      g.strokeStyle = `rgba(${CY},${(i % 3 ? .25 : .6) * o})`; g.beginPath(); g.moveTo(x1, y1); g.lineTo(x2, y2); g.stroke(); }
    // 一段亮弧在扫
    g.lineWidth = 2.2; g.strokeStyle = `rgba(${CY},${.9 * o})`; g.shadowColor = `rgba(${CY},.9)`; g.shadowBlur = FLAT ? 0 : 10; g.beginPath(); pen = false;
    for (let i = 0; i <= 40; i++) { const a = t * .35 + i / 40 * .7; if (!inHalf(a)) { pen = false; continue; } const [x, y] = ell(cx, cy, rx, ry, rot, a); pen ? g.lineTo(x, y) : g.moveTo(x, y); pen = true; }
    g.stroke(); g.shadowBlur = 0;
  }
  function base(g, cx, by, R, t) {
    // 投影底座：几层透视同心环 + 旋转虚线 + 向上的光锥
    // 光锥：从底座向上的柔光，左右也渐隐
    g.save(); const cg = g.createRadialGradient(cx, by, 0, cx, by, R * 1.4); cg.addColorStop(0, `rgba(${CY},.05)`); cg.addColorStop(1, `rgba(${CY},0)`);
    g.fillStyle = cg; g.beginPath(); g.moveTo(cx - R * .5, by); g.quadraticCurveTo(cx - R * .9, by - R * .8, cx - R * .7, by - R * 1.5); g.lineTo(cx + R * .7, by - R * 1.5); g.quadraticCurveTo(cx + R * .9, by - R * .8, cx + R * .5, by); g.closePath(); g.fill(); g.restore();
    const glow = g.createRadialGradient(cx, by, 0, cx, by, R * 1.05); glow.addColorStop(0, `rgba(${CY},.28)`); glow.addColorStop(1, `rgba(${CY},0)`);
    g.save(); g.translate(cx, by); g.scale(1, .2); g.fillStyle = glow; g.beginPath(); g.arc(0, 0, R * 1.05, 0, 7); g.fill();
    [[.45, .8, 0], [.62, .55, 1], [.8, .4, 0], [1, .28, 1]].forEach(([k, o, dash], i) => {
      g.lineWidth = i === 0 ? 2 : 1.2; g.strokeStyle = `rgba(${CY},${o})`; g.setLineDash(dash ? [6, 10] : []); g.lineDashOffset = (i % 2 ? -1 : 1) * t * 20;
      g.beginPath(); g.arc(0, 0, R * k, 0, 7); g.stroke(); });
    g.setLineDash([]);
    for (let i = 0; i < 48; i++) { const a = i / 48 * Math.PI * 2 - t * .1; g.strokeStyle = `rgba(${CY},${i % 4 ? .2 : .5})`; g.beginPath(); g.moveTo(Math.cos(a) * R * .9, Math.sin(a) * R * .9); g.lineTo(Math.cos(a) * R * .96, Math.sin(a) * R * .96); g.stroke(); }
    g.restore();
  }
  return {
    setColor(rgb) { if (rgb) CY = rgb; },
    setFlat(on) { FLAT = !!on; },
    draw(t, cx, cy, R) {
      gb.clearRect(0, 0, W, H); gf.clearRect(0, 0, W, H);
      base(gb, cx, cy + R * 1.2, R * 1.38, t);
      const rings = [[1.42, .36, -.42, 1], [1.62, .3, .3, .75]];
      for (const [k, sq, rot, o] of rings) { ring(gb, cx, cy, R * k, R * k * sq, rot, t, o, 'back'); ring(gf, cx, cy, R * k, R * k * sq, rot, t, o, 'front'); }
      // 方位读数
      gf.fillStyle = `rgba(${CY},.75)`; gf.font = '600 10px "Chakra Petch", monospace'; gf.textAlign = 'center';
      [['090°', 0], ['270°', Math.PI]].forEach(([s, a]) => { const [x, y] = ell(cx, cy, R * 1.62 + 22, R * 1.62 * .3 + 14, .3, a); gf.fillText(s, x, y); });
    },
  };
}
