// 声マネのワンショット音を解析し、種類の候補と特徴を返す。
// すべて端末内の信号処理で、外部には何も送らない。

// ---------- 小さな道具 ----------

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    const wr = Math.cos(ang), wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1, ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k, b = a + len / 2;
        const tr = re[b] * cr - im[b] * ci;
        const ti = re[b] * ci + im[b] * cr;
        re[b] = re[a] - tr; im[b] = im[a] - ti;
        re[a] += tr; im[a] += ti;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr; cr = ncr;
      }
    }
  }
}

const median = (arr) => {
  if (!arr.length) return NaN;
  const s = [...arr].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};

const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];
export function noteOf(hz) {
  if (!(hz > 0)) return null;
  const midi = Math.round(69 + 12 * Math.log2(hz / 440));
  return { name: NOTE_NAMES[((midi % 12) + 12) % 12], octave: Math.floor(midi / 12) - 1, midi };
}

// ---------- 特徴量 ----------

// スペクトルの形を測る帯域の境目（Hz）。12kHz より上は端末のマイクで差が大きいので使わない。
const BAND_EDGES = [60, 120, 250, 400, 630, 1000, 1600, 2500, 4000, 6300, 10000];

export function analyze(input, sr) {
  // 直流成分を除く
  let mean = 0;
  for (let i = 0; i < input.length; i++) mean += input[i];
  mean /= input.length || 1;
  const x = new Float32Array(input.length);
  for (let i = 0; i < x.length; i++) x[i] = input[i] - mean;

  const hop = Math.max(64, Math.round(sr * 0.005)); // 5ms
  const nFrames = Math.floor(x.length / hop);
  const env = new Float32Array(nFrames);
  for (let f = 0; f < nFrames; f++) {
    let s = 0;
    const o = f * hop;
    for (let i = 0; i < hop; i++) s += x[o + i] * x[o + i];
    env[f] = Math.sqrt(s / hop);
  }
  // 20ms 窓で滑らかにする（低い音の1周期ごとの揺れを「鳴り直し」と数えないため）
  {
    const tmp = Float32Array.from(env);
    for (let f = 0; f < nFrames; f++) {
      let a = 0, n = 0;
      for (let k = f - 2; k <= f + 1; k++) if (k >= 0 && k < nFrames) { a += tmp[k] * tmp[k]; n++; }
      env[f] = Math.sqrt(a / n);
    }
  }
  let peak = 0, peakFrame = 0;
  for (let f = 0; f < nFrames; f++) if (env[f] > peak) { peak = env[f]; peakFrame = f; }

  const result = { sampleRate: sr, peakRms: peak, peakDb: 20 * Math.log10(peak || 1e-9) };
  if (peak < 0.003) return { ...result, ok: false, reason: 'quiet' };

  // 音のある区間（ピークから -30dB 以内）
  const thr = peak * Math.pow(10, -30 / 20);
  // 途中の短い隙間（200ms以下）は同じ音として扱う（言葉の区切りもつなぐ）
  const gapMax = Math.round(0.2 * sr / hop);
  let start = peakFrame, end = peakFrame;
  for (let f = peakFrame, gap = 0; f >= 0; f--) {
    if (env[f] > thr) { start = f; gap = 0; } else if (++gap > gapMax) break;
  }
  for (let f = peakFrame, gap = 0; f < nFrames; f++) {
    if (env[f] > thr) { end = f; gap = 0; } else if (++gap > gapMax) break;
  }
  const duration = ((end - start + 1) * hop) / sr;
  const attack = ((peakFrame - start) * hop) / sr;

  // ピークから -12dB まで下がる時間
  let decayFrame = peakFrame;
  while (decayFrame < end && env[decayFrame] > peak * 0.25) decayFrame++;
  const decay = ((decayFrame - peakFrame) * hop) / sr;

  // 区間のうちピークから -12dB 以内にいる割合（持続する音ほど大きい）
  let loud = 0;
  for (let f = start; f <= end; f++) if (env[f] > peak * 0.25) loud++;
  const sustain = loud / (end - start + 1);

  // 区間内で音が途切れて再び立ち上がった回数（拍手・シェイカー判定用）
  let onsets = 0, below = true;
  for (let f = start; f <= end; f++) {
    if (below && env[f] > peak * 0.5) { onsets++; below = false; }
    else if (env[f] < peak * 0.2) below = true;
  }

  if (duration < 0.025) return { ...result, ok: false, reason: 'short', duration };

  // スペクトル（区間内、フレームのエネルギーで重み付け）
  const N = 1024;
  const win = new Float32Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (N - 1));
  const s0 = start * hop, s1 = Math.min(x.length, (end + 1) * hop);
  const specHop = 256;
  const binHz = sr / N;
  let wSum = 0, cSum = 0, flatSum = 0, lowSum = 0, highSum = 0, totSum = 0;
  const centroids = [];
  // 帯域ごとの強さ（スペクトルの形）。音全体と、立ち上がり40msの2つ。
  const bandK = BAND_EDGES.map((hz) => Math.min(N / 2, Math.max(1, Math.round(hz / binHz))));
  const bandAll = new Float64Array(BAND_EDGES.length - 1), bandHead = new Float64Array(BAND_EDGES.length - 1);
  const headEnd = s0 + Math.round(sr * 0.04);
  const re = new Float64Array(N), im = new Float64Array(N);
  for (let o = s0; o < s1; o += specHop) {
    let e = 0;
    for (let i = 0; i < N; i++) {
      const v = o + i < x.length ? x[o + i] : 0;
      re[i] = v * win[i]; im[i] = 0; e += v * v;
    }
    if (e < 1e-9) continue;
    fft(re, im);
    let p = 0, pc = 0, logSum = 0, low = 0, high = 0, cnt = 0;
    for (let k = 1; k < N / 2; k++) {
      const hz = k * binHz;
      if (hz < 40) continue;
      const pw = re[k] * re[k] + im[k] * im[k] + 1e-12;
      p += pw; pc += pw * hz; logSum += Math.log(pw); cnt++;
      if (hz < 250) low += pw;
      if (hz > 4000) high += pw;
    }
    const c = pc / p;
    for (let b = 0; b < bandAll.length; b++) {
      let bp = 0;
      for (let k = bandK[b]; k < bandK[b + 1]; k++) bp += re[k] * re[k] + im[k] * im[k];
      bandAll[b] += bp;
      if (o < headEnd) bandHead[b] += bp;
    }
    // 平坦度は「音の中心の帯域（重心の1/2〜2倍）」の中だけで測る。
    // 帯域の狭いノイズ（ツッ、シャー）は帯域内で平ら、声の倍音は山と谷がある。
    let lp = 0, ll = 0, lc = 0;
    const k0 = Math.max(1, Math.floor(c / 2 / binHz)), k1 = Math.min(N / 2 - 1, Math.ceil((c * 2) / binHz));
    for (let k = k0; k <= k1; k++) {
      const pw = re[k] * re[k] + im[k] * im[k] + 1e-12;
      lp += pw; ll += Math.log(pw); lc++;
    }
    const flat = lc > 2 ? Math.exp(ll / lc) / (lp / lc) : Math.exp(logSum / cnt) / (p / cnt);
    centroids.push({ c, e });
    wSum += e; cSum += c * e; flatSum += flat * e;
    lowSum += low * e / p; highSum += high * e / p; totSum += e;
  }
  const centroid = cSum / wSum;
  const flatness = flatSum / wSum;
  const lowRatio = lowSum / totSum;
  const highRatio = highSum / totSum;
  const shape = (arr) => {
    const db = [...arr].map((v) => 10 * Math.log10(v + 1e-12));
    const m = db.reduce((a, b) => a + b, 0) / db.length;
    return db.map((v) => v - m);
  };
  const bands = shape(bandAll), headBands = shape(bandHead);

  // 明るさの変化（前半と後半の重心を比べる、オクターブ単位）
  const third = Math.max(1, Math.floor(centroids.length / 3));
  const wavg = (arr) => {
    let a = 0, b = 0;
    for (const { c, e } of arr) { a += c * e; b += e; }
    return b ? a / b : NaN;
  };
  const cStart = wavg(centroids.slice(0, third));
  const cEnd = wavg(centroids.slice(-third));
  const centroidSlope = centroids.length >= 6 ? Math.log2(cEnd / cStart) : 0;

  // 音程（約12kHzへ間引いて自己相関）
  const dec = Math.max(1, Math.round(sr / 12000));
  const dsr = sr / dec;
  const ds = new Float32Array(Math.floor((s1 - s0) / dec));
  for (let i = 0; i < ds.length; i++) {
    let a = 0;
    for (let j = 0; j < dec; j++) a += x[s0 + i * dec + j];
    ds[i] = a / dec;
  }
  const W = Math.round(dsr * 0.02); // 20ms（速い音程の動きにも追従する）
  const minLag = Math.floor(dsr / 1600), maxLag = Math.ceil(dsr / 40);
  const pitches = [];
  let voicedFrames = 0, totalFrames = 0;
  for (let o = 0; o + W + maxLag < ds.length || (o === 0 && ds.length > W); o += Math.round(W / 2)) {
    totalFrames++;
    let e0 = 0;
    for (let i = 0; i < W; i++) e0 += ds[o + i] * ds[o + i];
    if (e0 < 1e-7) continue;
    let best = 0;
    const lagLimit = Math.min(maxLag, ds.length - o - W);
    const rs = new Float32Array(lagLimit + 2);
    for (let lag = minLag; lag <= lagLimit; lag++) {
      let s = 0, e1 = 0;
      for (let i = 0; i < W; i++) { s += ds[o + i] * ds[o + i + lag]; e1 += ds[o + i + lag] * ds[o + i + lag]; }
      rs[lag] = s / Math.sqrt(e0 * e1 + 1e-12);
      if (rs[lag] > best) best = rs[lag];
    }
    if (best > 0.65) {
      // 周期の整数倍でも相関は高くなるので、最大値の9割を超える最初の山（最短の周期）を採る
      let lag = minLag + 1;
      while (lag < lagLimit && !(rs[lag] >= best * 0.9 && rs[lag] >= rs[lag - 1] && rs[lag] >= rs[lag + 1])) lag++;
      voicedFrames++;
      pitches.push(dsr / lag);
    }
    if (o + W + maxLag >= ds.length) break;
  }
  const voiced = totalFrames ? voicedFrames / totalFrames : 0;
  // オクターブの取り違え（中央値からほぼ12・24半音ずれた値）を中央値の側へ戻す
  const mid0 = median(pitches);
  for (let i = 0; i < pitches.length; i++) {
    const st = 12 * Math.log2(pitches[i] / mid0);
    const oct = Math.round(st / 12);
    if (oct !== 0 && Math.abs(st - oct * 12) < 1.5) pitches[i] /= Math.pow(2, oct);
  }
  const pitch = pitches.length ? median(pitches) : NaN;
  let pitchSlope = 0, pitchStd = 0;
  if (pitches.length >= 3) {
    const st = pitches.map((p) => 12 * Math.log2(p / pitch));
    pitchStd = Math.sqrt(st.reduce((a, b) => a + b * b, 0) / st.length);
  }
  if (pitches.length >= 4) {
    const q = Math.max(1, Math.floor(pitches.length / 3));
    pitchSlope = 12 * Math.log2(median(pitches.slice(-q)) / median(pitches.slice(0, q)));
  }

  // 歪み（大きな値で張り付いているサンプルの割合）
  let clipped = 0, absMax = 0;
  for (let i = s0; i < s1; i++) absMax = Math.max(absMax, Math.abs(x[i]));
  for (let i = s0; i < s1; i++) if (Math.abs(x[i]) > absMax * 0.97) clipped++;
  const clipRatio = clipped / Math.max(1, s1 - s0);

  return {
    ...result,
    ok: true,
    duration, attack, decay, sustain, onsets,
    centroid, centroidSlope, flatness, lowRatio, highRatio,
    voiced, pitch, pitchSlope, pitchStd, clipRatio, bands, headBands,
    trim: { start: s0, end: s1 },
  };
}


// ---------- 判定 ----------

import { DRUM_MODEL } from './drum-model.js';
import { drumVector } from './drum-vector.js';

// キック・スネア・クローズドハット・オープンハットの確からしさ（合計1）。
// AVP データセットで学習したロジスティック回帰。知らない人の声マネで約71%当たる。
export function drumProbs(f) {
  if (!f.bands) return null;
  const m = DRUM_MODEL;
  const x = drumVector(f).map((v, d) => (v - m.mean[d]) / m.std[d]);
  const z = m.W2.map((w, k) => w.reduce((a, wv, j) => a + wv * x[j], m.b2[k]));
  const mx = Math.max(...z), e = z.map((v) => Math.exp(v - mx)), se = e.reduce((a, b) => a + b, 0);
  return Object.fromEntries(m.classes.map((c, k) => [c, e[k] / se]));
}

// 短く1回だけ鳴る音か（声マネのドラムの95%は0.5秒未満だった）
const PERC_TUNE = { strength: 0.4, floor: 0.6, mix: 0, other: 0.7 };
export function setPercTune(t) { Object.assign(PERC_TUNE, t); }
export function getPercTune() { return { ...PERC_TUNE }; }

// x が [lo, hi] にあれば 1、外れると対数距離に応じて下がる
function band(x, lo, hi, soft = 0.6) {
  if (!(x > 0)) return 0.05;
  if (x >= lo && x <= hi) return 1;
  const d = x < lo ? Math.log2(lo / x) : Math.log2(x / hi);
  return Math.exp(-(d * d) / (2 * soft * soft));
}
// 線形量向け
function lin(x, lo, hi, soft) {
  if (x >= lo && x <= hi) return 1;
  const d = x < lo ? lo - x : x - hi;
  return Math.exp(-(d * d) / (2 * soft * soft));
}

export const FAMILIES = [
  { id: 'drums', ja: 'ドラム' },
  { id: 'tonal', ja: 'ベース・シンセ' },
  { id: 'fx', ja: 'FX' },
  { id: 'vocal', ja: 'ボイス' },
];

// typical: 明るさ・長さの「普通」の基準（特徴語を付けるときに使う）
export const CATEGORIES = {
  kick:        { family: 'drums', label: 'Kick',        ja: 'キック',           typical: { c: 500,  d: 0.2 } },
  snare:       { family: 'drums', label: 'Snare',       ja: 'スネア',           typical: { c: 2500, d: 0.18 } },
  clap:        { family: 'drums', label: 'Clap',        ja: 'クラップ',         typical: { c: 2000, d: 0.15 } },
  hat_closed:  { family: 'drums', label: 'Closed Hat',  ja: 'クローズドハット', typical: { c: 6500, d: 0.07 } },
  hat_open:    { family: 'drums', label: 'Open Hat',    ja: 'オープンハット',   typical: { c: 6000, d: 0.4 } },
  crash:       { family: 'drums', label: 'Crash',       ja: 'クラッシュ',       typical: { c: 5000, d: 1.2 } },
  shaker:      { family: 'drums', label: 'Shaker',      ja: 'シェイカー',       typical: { c: 6000, d: 0.2 } },
  tom:         { family: 'drums', label: 'Tom',         ja: 'タム',             typical: { c: 700,  d: 0.25 } },
  perc:        { family: 'drums', label: 'Perc',        ja: 'パーカッション',   typical: { c: 1500, d: 0.1 } },
  808:         { family: 'tonal', label: '808',         ja: '808',              typical: { c: 400,  d: 0.9 } },
  bass:        { family: 'tonal', label: 'Bass',        ja: 'ベース',           typical: { c: 600,  d: 0.6 } },
  stab:        { family: 'tonal', label: 'Stab',        ja: 'スタブ',           typical: { c: 1500, d: 0.3 } },
  lead:        { family: 'tonal', label: 'Lead',        ja: 'リード',           typical: { c: 1500, d: 0.8 } },
  riser:       { family: 'fx',    label: 'Riser',       ja: 'ライザー',         typical: { c: 3000, d: 1.5 } },
  downlifter:  { family: 'fx',    label: 'Downlifter',  ja: 'ダウンリフター',   typical: { c: 3000, d: 1.2 } },
  whoosh:      { family: 'fx',    label: 'Whoosh',      ja: 'ホワッシュ',       typical: { c: 2000, d: 0.7 } },
  impact:      { family: 'fx',    label: 'Impact',      ja: 'インパクト',       typical: { c: 1500, d: 1.0 } },
  zap:         { family: 'fx',    label: 'Laser',       ja: 'レーザー',         typical: { c: 2000, d: 0.25 } },
  glitch:      { family: 'fx',    label: 'Glitch',      ja: 'グリッチ',         typical: { c: 3000, d: 0.5 } },
  texture:     { family: 'fx',    label: 'Texture',     ja: 'テクスチャー',     typical: { c: 2500, d: 2 } },
  vocal_shout: { family: 'vocal', label: 'Vocal Shot',  ja: '掛け声',           typical: { c: 1500, d: 0.4 } },
  vocal_chop:  { family: 'vocal', label: 'Vocal Chop',  ja: 'ボーカルチョップ', typical: { c: 1500, d: 0.5 } },
  vocal_phrase:{ family: 'vocal', label: 'Phrase',      ja: 'フレーズ',         typical: { c: 1500, d: 1.8 } },
};

// hasWords: 音声認識が言葉を拾ったか。拾えたなら「声そのものが欲しい」可能性が高い。
export function classify(f, { hasWords = false } = {}) {
  const C = f.centroid, D = f.duration, F = f.flatness, V = f.voiced;
  const noisy = Math.min(1, Math.max(0, (F - 0.1) / 0.35)); // 0=音程的, 1=ノイズ的
  const tonal = 1 - noisy;
  const sweepUp = Math.max(f.centroidSlope, f.pitchSlope / 12);
  const sweepDown = Math.max(-f.centroidSlope, -f.pitchSlope / 12);
  const low = f.lowRatio;
  const lowPitch = f.pitch > 0 ? band(f.pitch, 35, 160, 0.5) : 0.4;
  const steadyPitch = lin(f.pitchStd, 0, 1, 1);      // 音程がほぼ一定
  const movingPitch = lin(f.pitchStd, 1.5, 12, 1);   // 話し声のように動く
  const swell = lin(f.attack / Math.max(D, 0.01), 0.25, 0.75, 0.15); // 盛り上がってから消える
  const words = hasWords ? 3 : 1;
  const notWords = hasWords ? 0.5 : 1; // 言葉が聞き取れたら、声ネタ以外は控えめに
  const single = lin(f.onsets, 1, 3, 1.2); // 1回鳴る音（何度も鳴るならグリッチやフレーズ寄り）
  const Vs = 0.3 + 0.7 * V;

  const s = {
    kick:        band(C, 120, 900, 0.7) * band(D, 0.05, 0.38, 0.6) * (0.4 + 0.6 * Math.max(low * 2, tonal)) * lin(sweepUp, -9, 0.4, 0.4) * (V > 0.3 && f.pitch > 0 ? band(f.pitch, 40, 200, 0.4) : 1) * single * notWords,
    snare:       band(C, 1400, 5000, 0.5) * band(D, 0.06, 0.45, 0.6) * (0.3 + 0.7 * noisy) * single * notWords,
    clap:        band(C, 1000, 3500, 0.5) * band(D, 0.05, 0.35, 0.6) * (0.3 + 0.7 * noisy) * (f.onsets >= 2 ? 1.1 : 0.7) * notWords,
    hat_closed:  band(C, 4500, 14000, 0.4) * band(D, 0.02, 0.15, 0.5) * (0.2 + 0.8 * noisy) * single * notWords,
    hat_open:    band(C, 4000, 14000, 0.4) * band(D, 0.15, 0.75, 0.5) * (0.2 + 0.8 * noisy) * lin(swell, 0, 0.5, 0.3) * single * notWords,
    shaker:      band(C, 3500, 12000, 0.5) * band(D, 0.1, 0.5, 0.6) * (0.2 + 0.8 * noisy) * (f.onsets >= 2 && f.onsets <= 4 ? 1.0 : 0.45) * notWords,
    crash:       band(C, 2800, 12000, 0.5) * band(D, 0.7, 4, 0.5) * (0.2 + 0.8 * noisy) * lin(sweepUp, -0.4, 0.4, 0.3) * lin(f.sustain, 0, 0.5, 0.2) * single * notWords,
    tom:         band(C, 250, 1400, 0.6) * band(D, 0.1, 0.5, 0.5) * (0.3 + 0.7 * V) * band(f.pitch || 0, 140, 400, 0.4) * 0.7 * single * notWords,
    perc:        band(C, 700, 4500, 0.7) * band(D, 0.02, 0.15, 0.6) * 0.45 * single * notWords,

    808:         band(C, 80, 800, 0.6) * band(D, 0.45, 3, 0.35) * (0.3 + 0.7 * V) * (0.4 + 0.6 * lowPitch) * lin(sweepUp, -9, 0.4, 0.3) * single * notWords,
    bass:        band(C, 150, 1200, 0.6) * band(D, 0.35, 2, 0.4) * (0.2 + 0.8 * V) * band(f.pitch || 0, 60, 260, 0.5) * lin(f.sustain, 0.55, 1, 0.08) * 0.85 * single * notWords,
    stab:        band(C, 500, 4000, 0.6) * band(D, 0.08, 0.5, 0.6) * (0.2 + 0.8 * V) * band(f.pitch || 0, 180, 1000, 0.5) * steadyPitch * lin(f.centroidSlope, -1.2, 1.2, 0.6) * 0.9 * single * notWords,
    lead:        band(C, 500, 4000, 0.6) * band(D, 0.5, 4, 0.5) * (0.2 + 0.8 * V) * band(f.pitch || 0, 180, 1200, 0.5) * steadyPitch * lin(f.sustain, 0.4, 1, 0.2) * 0.8 * single * notWords,

    riser:       band(D, 0.7, 6, 0.3) * lin(sweepUp, 0.6, 10, 0.3) * single * notWords,
    downlifter:  band(D, 0.7, 6, 0.3) * lin(sweepDown, 0.8, 10, 0.3) * single * notWords,
    whoosh:      band(D, 0.45, 1.6, 0.35) * (0.2 + 0.8 * noisy) * swell * band(C, 600, 6000, 0.6) * 0.9 * single * notWords,
    impact:      band(D, 0.6, 4, 0.5) * band(f.attack, 0, 0.02, 1) * band(C, 300, 3000, 0.6) * (0.3 + 0.7 * noisy) * 0.6 * single * notWords,
    zap:         band(D, 0.08, 0.6, 0.5) * (0.3 + 0.7 * V) * band(f.pitch || 0, 350, 2500, 0.5) * lin(-f.pitchSlope, 7, 60, 3) * 1.2 * single * notWords,
    glitch:      band(D, 0.2, 2, 0.6) * lin(f.onsets, 4, 40, 1.2) * (1 - 0.6 * V) * 1.1 * notWords,
    texture:     band(D, 1.2, 10, 0.5) * lin(f.sustain, 0.6, 1, 0.15) * lin(Math.abs(f.centroidSlope), 0, 0.4, 0.3) * 0.8 * single * notWords,

    vocal_shout: band(D, 0.15, 1.2, 0.5) * Vs * band(f.pitch || 0, 90, 600, 0.5) * movingPitch * lin(f.onsets, 1, 3, 1) * 0.6 * words,
    vocal_chop:  band(D, 0.15, 1.5, 0.5) * Vs * band(f.pitch || 0, 150, 900, 0.5) * steadyPitch * 0.55 * (hasWords ? 2 : 1),
    vocal_phrase:band(D, 1, 8, 0.5) * (0.3 + 0.7 * V) * lin(f.onsets, 3, 40, 1) * movingPitch * 0.8 * words,
  };

  // ドラム4種類は学習したモデルで振り分ける。規則は「ドラムらしさの合計」だけに使う。
  const probs = drumProbs(f);
  if (probs) {
    // 音程がまっすぐ澄んでいる音（シンセのスタブなど）は、口の打撃音より楽器の声マネに近い
    const pure = lin(V, 0.9, 1, 0.05) * steadyPitch * lin(f.centroidSlope, -0.5, 0.5, 0.3);
    const perc = band(D, 0.03, 0.45, 0.4) * (f.onsets <= 2 ? 1 : 0.3) * notWords;
    const ruleMass = s.kick + s.snare + s.hat_closed + s.hat_open;
    const mass = Math.max(ruleMass, PERC_TUNE.floor * perc);
    // 学習データと違う音（合成音や別のマイク）で外れすぎないよう、規則の配分を少し混ぜる
    const rule = Object.fromEntries(Object.keys(probs).map((c) => [c, ruleMass > 0 ? s[c] / ruleMass : 0.25]));
    for (const c of Object.keys(probs)) s[c] = mass * ((1 - PERC_TUNE.mix) * probs[c] + PERC_TUNE.mix * rule[c]);
    // 学習していないドラム（タム・パーカッション・クラップ・シェイカー・クラッシュ）は規則のまま。
    // ただし声マネのキックやスネアを横取りしやすいので控えめにする。
    for (const c of ['tom', 'perc', 'clap', 'shaker', 'crash']) s[c] *= PERC_TUNE.other;
    // 短い打撃音なら、ドラム以外（ボイスを除く）を控えめにする
    for (const id of Object.keys(s)) {
      const fam = CATEGORIES[id].family;
      if (fam === 'tonal' || fam === 'fx') s[id] *= 1 - PERC_TUNE.strength * perc * (fam === 'tonal' ? 1 - 0.8 * pure : 1);
    }
  }

  const total = Object.values(s).reduce((a, b) => a + b, 0) || 1;
  return Object.entries(s)
    .map(([id, v]) => ({ id, family: CATEGORIES[id].family, score: v / total }))
    .sort((a, b) => b.score - a.score);
}

// 録った音の特徴を、Splice の音色タグに置き換える。
// 返す順は確からしい順。タグを重ねると0件になりやすいので、既定でオンにするのは先頭の1つだけ（声域は別枠）。
export function describe(f, categoryId) {
  const cat = CATEGORIES[categoryId];
  const t = cat?.typical ?? { c: 1500, d: 0.3 };
  const fam = cat?.family;
  const out = [];
  const add = (tag, ja, strength, extra = {}) => out.push({ id: tag, tag, word: tag, ja, strength, ...extra });

  if (fam === 'vocal') {
    // 声は明るさより声域が検索に効く。声域は他のタグと別に、既定でオン。
    if (f.voiced > 0.3 && f.pitch > 0) {
      if (f.pitch < 165) add('male', '男性', 9, { always: true });
      else if (f.pitch > 190) add('female', '女性', 9, { always: true });
    }
    return out;
  }

  const bright = Math.log2(f.centroid / t.c);   // 種類の典型より明るいか（オクターブ）
  const len = Math.log2(f.duration / t.d);       // 種類の典型より長いか
  const hardAttack = f.attack < 0.012;
  const tail = f.decay > 0 ? f.duration / Math.max(f.decay, 0.01) : 1;

  if (fam === 'drums') {
    if (hardAttack && f.decay < 0.12) add('punchy', 'パンチ', 2 + (0.012 - f.attack) * 100);
    if (len < -0.8) add(categoryId.startsWith('hat') || categoryId === 'snare' ? 'tight' : 'short', '短い', -len);
    else if (len > 0.8) add('long', '長い', len);
    if (bright < -0.6) add(categoryId === 'kick' || categoryId === 'tom' ? 'deep' : 'soft', categoryId === 'kick' || categoryId === 'tom' ? '低く太い' : '柔らかい', -bright);
    else if (bright > 0.6) add(categoryId === 'kick' || categoryId === 'snare' || categoryId === 'clap' ? 'hard' : 'metallic', categoryId === 'kick' || categoryId === 'snare' || categoryId === 'clap' ? '硬い' : '金属的', bright);
    if (!hardAttack && f.attack > 0.03) add('soft', '柔らかい', Math.min(2, f.attack * 30));
  } else if (fam === 'tonal') {
    if ((categoryId === '808' || categoryId === 'bass') && f.pitch > 0 && f.pitch < 70) add('sub', 'サブ', 2);
    if (len < -0.8) add('short', '短い', -len);
    else if (len > 0.8) add('long', '長い', len);
    if (bright < -0.6) add('deep', '低く太い', -bright);
    if (f.flatness > 0.3 && f.voiced > 0.3) add('distorted', '歪み', (f.flatness - 0.3) * 8);
  } else if (fam === 'fx') {
    if (len > 0.8) add('long', '長い', len);
    else if (len < -0.8) add('short', '短い', -len);
    if (f.flatness > 0.4) add('noise', 'ノイズ', (f.flatness - 0.4) * 6);
    if (tail > 2.5 && f.sustain < 0.4) add('wet', '残響', Math.min(2, tail / 3));
  }
  if (f.clipRatio > 0.02) add('distorted', '歪み', 3 + f.clipRatio * 20);

  // 同じタグが2回出たら強い方だけ残す
  const best = new Map();
  for (const w of out) if (!best.has(w.id) || best.get(w.id).strength < w.strength) best.set(w.id, w);
  return [...best.values()].sort((x, y) => y.strength - x.strength);
}

// Spliceのキー絞り込みに使うのは音程が意味を持つ種類だけ
export const KEYED = new Set(['808', 'bass', 'stab', 'lead', 'vocal_chop']);
