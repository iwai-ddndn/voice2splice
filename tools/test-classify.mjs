// 合成した「声マネ風」の音で判定を確かめる。実際の声とは違うので、あくまで動作確認用。
// 実行: node tools/test-classify.mjs
import { analyze, classify, describe, noteOf } from '../js/classify.js';
import { buildSpliceUrl } from '../js/splice.js';

const SR = 48000;
let seed = 1;
const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;

function render(dur, fn) {
  const pad = Math.round(0.15 * SR);
  const n = Math.round(dur * SR);
  const out = new Float32Array(n + pad * 2);
  for (let i = 0; i < pad; i++) out[i] = rand() * 0.0005; // 部屋の小さな雑音
  for (let i = 0; i < n; i++) out[pad + i] = fn(i / SR, i);
  for (let i = pad + n; i < out.length; i++) out[i] = rand() * 0.0005;
  return out;
}
// 2次のバンドパス（RBJ）を2段重ねて、ノイズを指定帯域に寄せる
function biquadBP(fc, q) {
  const w = (2 * Math.PI * fc) / SR, al = Math.sin(w) / (2 * q), a0 = 1 + al;
  const b0 = al / a0, b2 = -al / a0, a1 = (-2 * Math.cos(w)) / a0, a2 = (1 - al) / a0;
  let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
  return (x) => { const y = b0 * x + b2 * x2 - a1 * y1 - a2 * y2; x2 = x1; x1 = x; y2 = y1; y1 = y; return y; };
}
function filteredNoise(lo, hi) {
  const fc = Math.sqrt(lo * hi), q = fc / (hi - lo);
  const f1 = biquadBP(fc, q), f2 = biquadBP(fc, q);
  return () => f2(f1(rand())) * 3;
}
// 声の「うー」「だー」に近い音：倍音を母音の響き（フォルマント）で重み付けする。
// 音程が動いても正しい周波数になるよう、位相を積み上げる。
const VOWEL = { u: [300, 870], o: [500, 900], a: [750, 1200], e: [500, 1900] };
function makeVoice() {
  let phase = 0;
  return (f0, vowel = 'u') => {
    phase += f0 / SR;
    const [F1, F2] = VOWEL[vowel];
    let s = 0;
    for (let k = 1; k * f0 < 5000; k++) {
      const hz = k * f0;
      const g = Math.exp(-((Math.log2(hz / F1)) ** 2) / 0.18) + 0.6 * Math.exp(-((Math.log2(hz / F2)) ** 2) / 0.18) + 0.08;
      s += g * Math.sin(2 * Math.PI * k * phase) / Math.sqrt(k);
    }
    return s * 0.4;
  };
}
const V = (fn) => () => { const v = makeVoice(); return fn(v); };

const cases = {
  kick: V((v) => render(0.18, (t) => v(120 - 150 * t, 'u') * Math.exp(-t * 20))),
  808: V((v) => render(0.9, (t) => v(70 * (1 - 0.1 * t), 'u') * Math.exp(-t * 2.5))),
  snare: (() => { const n = filteredNoise(1500, 5000); return () => { const v = makeVoice(); return render(0.16, (t) => (n() + v(200, 'e') * 0.15) * Math.exp(-t * 18) * 0.5); }; })(),
  hat_closed: (() => { const n = filteredNoise(5000, 11000); return () => render(0.06, (t) => n() * Math.exp(-t * 50) * 0.5); })(),
  hat_open: (() => { const n = filteredNoise(5000, 11000); return () => render(0.45, (t) => n() * Math.exp(-t * 6) * 0.5); })(),
  crash: (() => { const n = filteredNoise(3000, 9000); return () => render(1.6, (t) => n() * Math.exp(-t * 2) * 0.5); })(),
  riser: (() => { const lo = filteredNoise(400, 1500), hi = filteredNoise(4000, 10000); return () => render(1.5, (t) => (lo() * (1 - t / 1.5) + hi() * (t / 1.5)) * 0.4); })(),
  stab: V((v) => render(0.25, (t) => v(330, 'a') * Math.exp(-t * 8))),
  whoosh: (() => { const n = filteredNoise(800, 4000); return () => render(0.8, (t) => n() * Math.sin(Math.PI * Math.min(1, t / 0.8)) ** 2 * 0.5); })(),
  zap: V((v) => render(0.3, (t) => v(1200 * Math.exp(-t * 7), 'e') * Math.exp(-t * 4))),
  glitch: (() => { const n = filteredNoise(1000, 6000); return () => render(0.6, (t) => ((t * 12) % 1 < 0.35 ? n() : 0) * 0.5); })(),
  texture: (() => { const n = filteredNoise(1500, 6000); return () => render(2.5, (t) => n() * 0.3 * (1 - 0.1 * Math.sin(t * 3))); })(),
  vocal_phrase: V((v) => render(1.4, (t) => {
    const syl = Math.floor(t / 0.35), ph = (t % 0.35) / 0.35;
    const f0 = [180, 240, 150, 210][syl] * (1 + 0.15 * Math.sin(ph * Math.PI));
    return ph < 0.8 ? v(f0, ['a', 'e', 'o', 'a'][syl]) * Math.sin(Math.PI * ph / 0.8) : 0;
  })),
};
// 音声認識で言葉が拾えた場合
const withWords = {
  vocal_shout: V((v) => render(0.35, (t) => v(200 + 160 * Math.sin(Math.PI * t / 0.35) - 120 * (t / 0.35), 'e') * Math.sin(Math.PI * Math.min(1, t / 0.35)))),
};

let pass = 0;
const all = [...Object.entries(cases).map(([k, v]) => [k, v, false]), ...Object.entries(withWords).map(([k, v]) => [k, v, true])];
for (const [expect, make, hasWords] of all) {
  const buf = make();
  const t0 = performance.now();
  const f = analyze(buf, SR);
  const ms = performance.now() - t0;
  if (!f.ok) { console.log(`${expect.padEnd(11)} NG: ${f.reason}`); continue; }
  const ranked = classify(f, { hasWords });
  const top = ranked[0].id;
  // キック・スネア・ハイハットは実際の声マネ（AVP）で学習したモデルが決める。
  // 合成音は実際の声とスペクトルが違うので、ここではドラムに分類され、上位2つに入れば合格とする（精度は tools/eval-avp.mjs で測る）。
  const LEARNED = new Set(['kick', 'snare', 'hat_closed', 'hat_open']);
  const ok = top === expect || (LEARNED.has(expect) && ranked[0].family === 'drums' && ranked.slice(0, 2).some((r) => r.id === expect));
  if (ok) pass++;
  const note = noteOf(f.pitch);
  console.log(
    `${ok ? 'OK' : 'NG'} ${expect.padEnd(11)} → ${ranked.slice(0, 3).map((r) => `${r.id}:${r.score.toFixed(2)}`).join(' ')}` +
      `  | C=${f.centroid.toFixed(0)}Hz D=${(f.duration * 1000).toFixed(0)}ms flat=${f.flatness.toFixed(2)} V=${f.voiced.toFixed(2)} P=${note ? note.name + note.octave : '-'} slope=${f.centroidSlope.toFixed(2)} ` +
      `| on=${f.onsets} pStd=${f.pitchStd.toFixed(1)} pSl=${f.pitchSlope.toFixed(1)} sus=${f.sustain.toFixed(2)} att=${(f.attack*1000).toFixed(0)}`
  );
}
console.log(`\n${pass}/${all.length} passed`);
console.log(buildSpliceUrl({ category: '808', words: ['dark'], genre: 'trap', key: 'F#' }));
