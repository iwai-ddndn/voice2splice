// AVP の特徴（tools/eval-avp.mjs --dump の出力）から、ドラム4種類を見分ける小さなモデルを学習する。
// 評価は参加者ごとに分けて行う（知らない人の声マネにどれだけ当たるか）。
// 使い方: node tools/train-drums.mjs features.json [--hidden 16] [--write js/drum-model.js]
import { readFileSync, writeFileSync } from 'node:fs';
import { drumVector } from '../js/drum-vector.js';

const rows = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const H = Number(arg('--hidden', 16));
const writeTo = arg('--write', null);
const CLASSES = ['kick', 'snare', 'hat_closed', 'hat_open'];

const X = rows.map((r) => drumVector(r.f));
const Y = rows.map((r) => CLASSES.indexOf(r.label));
const P = rows.map((r) => Number(r.p));
const D = X[0].length, K = CLASSES.length;

// 乱数（再現できるよう固定）
let seed = 7;
const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
const gauss = () => Math.sqrt(-2 * Math.log(rnd() + 1e-12)) * Math.cos(2 * Math.PI * rnd());

function stats(idx) {
  const mean = new Array(D).fill(0), std = new Array(D).fill(0);
  for (const i of idx) X[i].forEach((v, d) => { mean[d] += v; });
  mean.forEach((_, d) => { mean[d] /= idx.length; });
  for (const i of idx) X[i].forEach((v, d) => { std[d] += (v - mean[d]) ** 2; });
  std.forEach((_, d) => { std[d] = Math.sqrt(std[d] / idx.length) || 1; });
  return { mean, std };
}

// 隠れ層1つ（tanh）＋ softmax。H=0 ならロジスティック回帰。
function train(idx, { epochs = 60, lr = 0.05, l2 = 1e-3 } = {}) {
  const { mean, std } = stats(idx);
  const inDim = H > 0 ? H : D;
  const W1 = H > 0 ? Array.from({ length: H }, () => Array.from({ length: D }, () => gauss() * Math.sqrt(1 / D))) : null;
  const b1 = new Array(H).fill(0);
  const W2 = Array.from({ length: K }, () => Array.from({ length: inDim }, () => gauss() * Math.sqrt(1 / inDim)));
  const b2 = new Array(K).fill(0);
  const order = [...idx];
  for (let ep = 0; ep < epochs; ep++) {
    for (let i = order.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [order[i], order[j]] = [order[j], order[i]]; }
    const rate = lr * (1 - ep / epochs) + 0.002;
    for (const n of order) {
      const x = X[n].map((v, d) => (v - mean[d]) / std[d]);
      const h = H > 0 ? W1.map((w, j) => Math.tanh(w.reduce((a, wv, d) => a + wv * x[d], b1[j]))) : x;
      const z = W2.map((w, k) => w.reduce((a, wv, j) => a + wv * h[j], b2[k]));
      const m = Math.max(...z), e = z.map((v) => Math.exp(v - m)), se = e.reduce((a, b) => a + b, 0);
      const g = e.map((v, k) => v / se - (k === Y[n] ? 1 : 0));
      const gh = H > 0 ? new Array(H).fill(0) : null;
      for (let k = 0; k < K; k++) {
        for (let j = 0; j < inDim; j++) {
          if (gh) gh[j] += g[k] * W2[k][j];
          W2[k][j] -= rate * (g[k] * h[j] + l2 * W2[k][j]);
        }
        b2[k] -= rate * g[k];
      }
      if (H > 0) {
        for (let j = 0; j < H; j++) {
          const gj = gh[j] * (1 - h[j] * h[j]);
          for (let d = 0; d < D; d++) W1[j][d] -= rate * (gj * x[d] + l2 * W1[j][d]);
          b1[j] -= rate * gj;
        }
      }
    }
  }
  return { mean, std, W1, b1, W2, b2 };
}

function predict(m, xv) {
  const x = xv.map((v, d) => (v - m.mean[d]) / m.std[d]);
  const h = m.W1 ? m.W1.map((w, j) => Math.tanh(w.reduce((a, wv, d) => a + wv * x[d], m.b1[j]))) : x;
  const z = m.W2.map((w, k) => w.reduce((a, wv, j) => a + wv * h[j], m.b2[k]));
  const mx = Math.max(...z), e = z.map((v) => Math.exp(v - mx)), se = e.reduce((a, b) => a + b, 0);
  return e.map((v) => v / se);
}

// 参加者を7組に分けて、1組ずつ外して学習・評価
const people = [...new Set(P)].sort((a, b) => a - b);
const fold = new Map(people.map((p, i) => [p, i % 7]));
const conf = CLASSES.map(() => new Array(K).fill(0));
let hit = 0, n = 0;
for (let k = 0; k < 7; k++) {
  const tr = [], te = [];
  P.forEach((p, i) => (fold.get(p) === k ? te : tr).push(i));
  const m = train(tr);
  for (const i of te) {
    const pr = predict(m, X[i]);
    const got = pr.indexOf(Math.max(...pr));
    conf[Y[i]][got]++; n++; if (got === Y[i]) hit++;
  }
}
console.log(`hidden=${H} dims=${D} 知らない人での正解率 ${(hit / n * 100).toFixed(1)}% (n=${n})`);

// アプリと同じ判定（全23種類から選ぶ）で、知らない人の声マネがどれだけ当たるか
if (process.argv.includes('--pipeline') && H === 0) {
  const { classify } = await import('../js/classify.js');
  const { DRUM_MODEL } = await import('../js/drum-model.js');
  const saved = { ...DRUM_MODEL };
  let h1 = 0, fam = 0, t3 = 0;
  for (let k = 0; k < 7; k++) {
    const tr = [], te = [];
    P.forEach((p, i) => (fold.get(p) === k ? te : tr).push(i));
    Object.assign(DRUM_MODEL, train(tr));
    for (const i of te) {
      const r = classify(rows[i].f);
      if (r[0].id === rows[i].label) h1++;
      if (r[0].family === 'drums') fam++;
      if (r.slice(0, 3).some((x) => x.id === rows[i].label)) t3++;
    }
  }
  Object.assign(DRUM_MODEL, saved);
  console.log(`アプリの判定（全23種類）: 1位 ${(h1 / n * 100).toFixed(1)}%  上位3つ ${(t3 / n * 100).toFixed(1)}%  ドラムに分類 ${(fam / n * 100).toFixed(1)}%`);
}
CLASSES.forEach((c, i) => {
  const t = conf[i].reduce((a, b) => a + b, 0);
  console.log(c.padEnd(11), conf[i].map((v, j) => `${CLASSES[j]}:${(v / t * 100).toFixed(0)}%`).join(' '));
});

if (writeTo) {
  const m = train(rows.map((_, i) => i));
  const r = (a) => (Array.isArray(a[0]) ? a.map(r) : a.map((v) => Math.round(v * 10000) / 10000));
  writeFileSync(writeTo, `// tools/train-drums.mjs が AVP データセット（Amateur Vocal Percussion, CC BY 4.0,
// Alejandro Delgado, doi:10.5281/zenodo.3250230）から作った重み。手で編集しない。
// 参加者を分けた検証での正解率: ${(hit / n * 100).toFixed(1)}%（${n}音）
export const DRUM_MODEL = ${JSON.stringify({ classes: CLASSES, mean: r(m.mean), std: r(m.std), W1: m.W1 && r(m.W1), b1: r(m.b1), W2: r(m.W2), b2: r(m.b2) })};
`);
  console.log('wrote', writeTo);
}
