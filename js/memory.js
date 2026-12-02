// 利用者が確定した判定（「Splice で開く」を押したときの種類）を端末内に覚え、次の判定に混ぜる。
// 声マネの癖は人ごとに違うため、規則だけより本人の例が効く。データは localStorage にだけ置く。

const KEY = 'v2s-examples';
const MAX = 300;

// 特徴を、だいたい同じ幅に揃えた数値の並びにする
export function vectorOf(f) {
  return [
    Math.log2(Math.max(f.centroid, 50) / 1000),          // 明るさ（オクターブ）
    Math.log2(Math.max(f.duration, 0.01) / 0.3),         // 長さ
    f.flatness * 4,                                      // ノイズっぽさ
    Math.log2(Math.max(f.attack, 0.001) / 0.01) * 0.5,   // 立ち上がり
    f.voiced * 2,                                        // 音程があるか
    Math.log2(Math.max(f.onsets, 1)),                    // 鳴り直しの回数
    f.lowRatio * 3,
    f.highRatio * 3,
    Math.max(-3, Math.min(3, f.centroidSlope)),          // 明るさの動き
    Math.max(-3, Math.min(3, f.pitchSlope / 12)),        // 音程の動き
    f.sustain * 2,
  ];
}

function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}

export function remember(f, category) {
  const list = load();
  list.push({ v: vectorOf(f).map((x) => Math.round(x * 1000) / 1000), c: category });
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX))); } catch {}
}

export function exampleCount() { return load().length; }

// 規則による順位に、近い例の種類を足し込んで並べ直す
export function adjust(ranked, f) {
  const list = load();
  if (!list.length) return ranked;
  const v = vectorOf(f);
  const near = list
    .map((e) => ({ c: e.c, d: Math.hypot(...e.v.map((x, i) => x - v[i])) }))
    .sort((a, b) => a.d - b.d)
    .slice(0, 5);
  const vote = {};
  for (const n of near) vote[n.c] = (vote[n.c] ?? 0) + Math.exp(-(n.d * n.d) / 2); // 距離1.4で約0.37
  const out = ranked.map((r) => ({ ...r, score: r.score + 0.6 * (vote[r.id] ?? 0) }));
  return out.sort((a, b) => b.score - a.score);
}
