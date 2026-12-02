// AVP データセット（Amateur Vocal Percussion, CC BY 4.0, doi:10.5281/zenodo.3250230）で
// ドラムの判定がどれだけ当たるかを測る。データは配布物に含めない。
// 使い方: node tools/eval-avp.mjs <AVP_Dataset を展開したフォルダ> [--dump features.json]
import { readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { join, extname, basename, dirname } from 'node:path';
import { analyze, classify } from '../js/classify.js';

const root = process.argv[2];
if (!root) { console.error('usage: node tools/eval-avp.mjs <dir> [--dump out.json]'); process.exit(1); }
const dumpAt = process.argv.indexOf('--dump');
const dumpPath = dumpAt > 0 ? process.argv[dumpAt + 1] : null;

function walk(d, out = []) {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p, out); else out.push(p);
  }
  return out;
}

// PCM16/24/32・float32 の WAV をモノラルの Float32Array にする
function readWav(path) {
  const b = readFileSync(path);
  let o = 12, fmt = null, data = null;
  while (o + 8 <= b.length) {
    const id = b.toString('ascii', o, o + 4), size = b.readUInt32LE(o + 4);
    if (id === 'fmt ') fmt = { format: b.readUInt16LE(o + 8), ch: b.readUInt16LE(o + 10), sr: b.readUInt32LE(o + 12), bits: b.readUInt16LE(o + 22) };
    if (id === 'data') data = b.subarray(o + 8, o + 8 + size);
    o += 8 + size + (size & 1);
  }
  const bytes = fmt.bits / 8, n = Math.floor(data.length / bytes / fmt.ch);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let c = 0; c < fmt.ch; c++) {
      const p = (i * fmt.ch + c) * bytes;
      let v;
      if (fmt.format === 3) v = data.readFloatLE(p);
      else if (bytes === 2) v = data.readInt16LE(p) / 32768;
      else if (bytes === 3) v = data.readIntLE(p, 3) / 8388608;
      else v = data.readInt32LE(p) / 2147483648;
      s += v;
    }
    out[i] = s / fmt.ch;
  }
  return { samples: out, sr: fmt.sr };
}

const LABEL = { kd: 'kick', sd: 'snare', hhc: 'hat_closed', hho: 'hat_open' };

const files = walk(root);
const wavs = files.filter((f) => extname(f).toLowerCase() === '.wav' && !/noise/i.test(f) && !f.includes('__MACOSX'));
const conf = {}, famConf = {};
const rows = [];
let total = 0, hit = 0, top3 = 0, skipped = 0;

for (const wav of wavs) {
  const csv = join(dirname(wav), basename(wav, extname(wav)) + '.csv');
  let text;
  try { text = readFileSync(csv, 'utf8'); } catch { continue; }
  const events = text.trim().split(/\r?\n/).map((l) => l.split(',').map((x) => x.trim()))
    .filter((c) => c.length >= 2 && !Number.isNaN(parseFloat(c[0])) && LABEL[c[1]?.toLowerCase()])
    .map((c) => ({ t: parseFloat(c[0]), label: LABEL[c[1].toLowerCase()] }));
  if (!events.length) continue;
  const { samples, sr } = readWav(wav);
  const participant = (wav.match(/Participant_(\d+)/i) || [])[1] ?? basename(dirname(wav));
  const modality = /fixed/i.test(wav) ? 'fixed' : 'personal';
  for (let k = 0; k < events.length; k++) {
    // 1音ずつ切り出す。前に20ms、次の音の20ms前まで（最大0.6秒）。前後に無音を足して録音らしくする。
    const a = Math.max(0, Math.round((events[k].t - 0.02) * sr));
    const endT = k + 1 < events.length ? events[k + 1].t - 0.02 : events[k].t + 0.6;
    const b = Math.min(samples.length, Math.round(Math.min(endT, events[k].t + 0.6) * sr));
    if (b - a < sr * 0.03) { skipped++; continue; }
    const pad = Math.round(sr * 0.15);
    const clip = new Float32Array(b - a + pad * 2);
    clip.set(samples.subarray(a, b), pad);
    const f = analyze(clip, sr);
    if (!f.ok) { skipped++; continue; }
    const ranked = classify(f);
    const want = events[k].label, got = ranked[0].id;
    total++;
    if (got === want) hit++;
    if (ranked.slice(0, 3).some((r) => r.id === want)) top3++;
    conf[want] ??= {}; conf[want][got] = (conf[want][got] ?? 0) + 1;
    famConf[ranked[0].family] = (famConf[ranked[0].family] ?? 0) + 1;
    if (dumpPath) rows.push({ p: participant, m: modality, label: want, f: { ...f, trim: undefined } });
  }
}

console.log(`files=${wavs.length} utterances=${total} skipped=${skipped}`);
console.log(`top1=${(hit / total * 100).toFixed(1)}%  top3=${(top3 / total * 100).toFixed(1)}%`);
console.log('family of top1:', famConf);
for (const [want, row] of Object.entries(conf)) {
  const n = Object.values(row).reduce((x, y) => x + y, 0);
  const top = Object.entries(row).sort((x, y) => y[1] - x[1]).slice(0, 6).map(([k, v]) => `${k}:${(v / n * 100).toFixed(0)}%`).join(' ');
  console.log(`${want.padEnd(11)} n=${String(n).padStart(4)}  ${top}`);
}
if (dumpPath) writeFileSync(dumpPath, JSON.stringify(rows));
