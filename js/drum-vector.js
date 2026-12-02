// ドラムの種類（キック・スネア・クローズドハット・オープンハット）を見分けるための特徴の並び。
// 学習（tools/train-drums.mjs）と判定（classify.js）で同じものを使う。
export function drumVector(f) {
  const lg = (v, lo) => Math.log2(Math.max(v, lo));
  return [
    ...f.bands, ...f.headBands,
    lg(f.centroid, 50), lg(f.duration, 0.01), f.flatness, lg(f.attack, 0.001), lg(f.decay, 0.001),
    f.sustain, f.voiced, lg(f.onsets, 1), f.lowRatio, f.highRatio,
    Math.max(-3, Math.min(3, f.centroidSlope)),
  ];
}
