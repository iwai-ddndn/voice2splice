// Splice のワンショット検索URLを組み立てる。Splice のデータは取得しない。
// タグIDは 2026-12-02 に splice.com の検索画面のリンクから確認したもの。
// 確認した挙動：tags と key はログアウト状態でも絞り込みが効く。q はログアウト状態では反映されなかった。

const TAG = {
  drums: '62e4d5d5-4063-4fe0-a8ca-6a11619e8ed5',
  kicks: 'f17504bb-33f0-4611-a4ac-4e86274f109f',
  snares: '08769d8d-b9b9-489b-bf4b-72a58ca37caf',
  claps: 'd060adaa-8b23-4665-a4fe-15c0696b2e43',
  hats: '3e3e0aa3-963f-4830-a74b-f62dafcf9249',
  closed: 'ab0b91f5-9934-4624-88ba-1977bacc0b71',
  open: 'db9e5327-4de0-4622-8b68-1e164b686821',
  cymbals: '31227970-a920-4288-ad33-da0cd6f0cc6a',
  crash: '7b3494c8-361c-4a09-ba80-b25a315b322e',
  shakers: 'f9b363f5-ad4a-4214-b32e-a205075161bd',
  toms: '41845e8f-9de1-4e89-9c40-341e8a4c3fb3',
  percussion: '8db1fa7d-2ac6-4fae-9f97-fdb13690135b',
  808: '19433857-acfb-40e5-b086-18e459483023',
  bass: '842a2218-1221-4f96-9413-608c83d054f1',
  synth: 'd5b91338-6269-4dde-9448-e1dbc3cf1ac5',
  stabs: 'cdcbbd11-8433-4c10-a76c-79bdbed933b6',
  fx: '107d2914-6ad5-4de3-a60b-9be20b24b4e1',
  risers: '5dd50535-9653-41be-bbd3-733343923d4d',
  sweeps: 'd388b1f1-e9c4-41d3-89b9-5a4b1dddaafc',
  impacts: '1dc77bca-6ec8-4ee7-8c2e-b251e619cc52',
  glitch: 'a4772688-099f-483b-abae-1e51d2cbd2b5',
  textures: '039ef920-a9e9-4b36-892b-40f9a3afaa40',
  'science fiction': '68fae69b-22c1-48a5-aae8-5ee7fcc17c00',
  leads: '88cfc92e-899b-47dc-a855-0ec7ba8add11',
  vocals: '8d201ce4-4a78-4684-8afd-467fa2ea109c',
  adlib: '717fa6a5-a938-4aa1-92f6-21bc59f13909',
  phrases: 'd01a7496-11b5-45a0-a2d9-5930a4295dac',
  male: 'cc7f6a71-6706-4ae0-b4f9-c611539f9afa',
  female: '27eb920a-144d-4497-9242-edc8c035b8bf',
  // ジャンル
  trap: 'db48570c-6e15-4f8b-8fdb-c63b2d26cc66',
  hiphop: '5b78c4d9-4555-464f-bce2-5961c74b6446',
  boombap: '76369676-7df0-461e-966e-00e9122208d2',
  lofi: 'd6949986-73ad-478d-8fb6-5bb91df4196d',
  rnb: '3d8b3172-e93a-4fe0-aa3b-4d8c22026b23',
  house: '17a74e87-ed5b-4d27-ab49-0753aa28302d',
  techno: 'dfd79b66-34f9-42be-a50c-916546c72c50',
  dnb: 'e52fea78-eebd-4b18-a1e5-b413b69d3fae',
  edm: 'b5758088-7050-4e63-8ad6-988ee02377a9',
  pop: 'f136a231-7037-4c27-95f8-dd528b50e824',
};

// 種類 → Splice のタグ名（表示用）とタグID
export const CATEGORY_TAGS = {
  kick: ['kicks'],
  snare: ['snares'],
  clap: ['claps'],
  hat_closed: ['hats', 'closed'],
  hat_open: ['hats', 'open'],
  crash: ['cymbals', 'crash'],
  shaker: ['shakers'],
  tom: ['toms'],
  perc: ['percussion'],
  808: ['808'],
  bass: ['bass'],
  stab: ['synth', 'stabs'],
  lead: ['synth', 'leads'],
  riser: ['fx', 'risers'],
  downlifter: ['fx', 'sweeps'],
  whoosh: ['fx', 'sweeps'],
  impact: ['fx', 'impacts'],
  zap: ['fx', 'science fiction'],
  glitch: ['fx', 'glitch'],
  texture: ['fx', 'textures'],
  vocal_shout: ['vocals', 'adlib'],
  vocal_chop: ['vocals'],
  vocal_phrase: ['vocals', 'phrases'],
};

// タグだけでは区別できない種類は、検索語でも補う
const CATEGORY_WORDS = { downlifter: 'downlifter', whoosh: 'whoosh', zap: 'laser', vocal_chop: 'chop' };

export const GENRES = [
  { id: 'trap', label: 'Trap' },
  { id: 'hiphop', label: 'Hip Hop', tag: 'hip hop' },
  { id: 'boombap', label: 'Boom Bap', tag: 'boom bap' },
  { id: 'lofi', label: 'Lo-Fi', tag: 'lo-fi hip hop' },
  { id: 'rnb', label: 'R&B', tag: 'rnb' },
  { id: 'house', label: 'House' },
  { id: 'techno', label: 'Techno' },
  { id: 'dnb', label: 'DnB', tag: 'drum and bass' },
  { id: 'edm', label: 'EDM' },
  { id: 'pop', label: 'Pop' },
];

export function buildSpliceUrl({ category, words = [], tags = [], genre = null, key = null }) {
  const p = new URLSearchParams();
  p.append('asset_category_slug', 'oneshot');
  for (const t of [...(CATEGORY_TAGS[category] ?? []), ...tags]) if (TAG[t]) p.append('tags', TAG[t]);
  if (genre && TAG[genre]) p.append('tags', TAG[genre]);
  if (key) p.append('key', key.toLowerCase());
  const q = [CATEGORY_WORDS[category], ...words].filter(Boolean);
  if (q.length) p.append('q', q.join(' '));
  return `https://splice.com/sounds/search/samples?${p.toString()}`;
}
