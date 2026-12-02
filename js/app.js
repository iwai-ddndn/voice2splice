import { analyze, classify, describe, noteOf, CATEGORIES, FAMILIES, KEYED } from './classify.js';
import { buildSpliceUrl, GENRES } from './splice.js';
import { adjust, remember } from './memory.js';

const $ = (id) => document.getElementById(id);
const el = {
  mode: $('mode'), message: $('message'), hints: $('hints'), scope: $('scope'), meter: $('meter'),
  readout: $('readout'), typeEn: $('typeEn'), typeJa: $('typeJa'), metrics: $('metrics'),
  controls: $('controls'), familyKeys: $('familyKeys'), typeKeys: $('typeKeys'),
  phraseGroup: $('phraseGroup'), phrase: $('phrase'),
  wordGroup: $('wordGroup'), wordKeys: $('wordKeys'), genreKeys: $('genreKeys'), clock: $('clock'),
  recBtn: $('recBtn'), recLabel: $('recLabel'), playBtn: $('playBtn'),
  fileInput: $('fileInput'), sendBtn: $('sendBtn'), listenBtn: $('listenBtn'), listenNote: $('listenNote'),
  unit: $('unit'),
};

const MAX_REC_SEC = 4;
const WAIT_SEC = 5;
const TAIL_SILENCE_SEC = 0.6;

const state = {
  ctx: null,
  rec: null,          // 録音中の情報
  samples: null, sr: 0,
  features: null, ranked: [],
  category: null,
  words: [],          // {id, word, ja, on}
  key: null, keyOn: true,
  genre: null,
  transcript: '',     // 音声認識で拾った言葉
  phrase: '',         // ボイスの検索語（認識結果を手で直せる）
  listen: false,      // 言葉の認識を使うか
  remembered: false,  // この録音の判定を覚えたか
  view: null,         // 結果の波形の表示範囲
  audioUrl: null,     // 再生用のWAV
};

const AC = window.AudioContext || window.webkitAudioContext;
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 表示窓 ----------

// 画面に文章を出すのはエラーのときだけ。ほかの状態は表示窓の形で伝え、文は読み上げ用に渡す。
function setMode(mode, label, message = '') {
  el.mode.dataset.state = mode;
  if (mode !== 'busy') el.unit.dataset.phase = mode === 'result' ? 'result' : 'idle';
  el.mode.textContent = label;
  el.message.textContent = message;
  el.message.classList.toggle('visually-hidden', mode !== 'error');
  if (mode !== 'rec' && mode !== 'result') el.clock.textContent = '';
  // 録音中・エラー時は前の判定を下げ、例の表示に戻す
  if (mode === 'rec' || mode === 'error') clearResult();
}

function clearResult() {
  state.features = null;
  state.view = null;
  state.category = null;
  el.readout.hidden = true;
  el.controls.hidden = true;
  el.hints.hidden = false;
  el.playBtn.disabled = true;
  setSendEnabled(false);
  clearScope();
  window.scrollTo({ top: 0 });
}

function sizeCanvas() {
  const c = el.scope, dpr = window.devicePixelRatio || 1;
  const r = c.getBoundingClientRect();
  c.width = Math.round(r.width * dpr);
  c.height = Math.round(r.height * dpr);
  return c.getContext('2d');
}

function inkColor() {
  return getComputedStyle(document.documentElement).getPropertyValue('--ink').trim() || '#2a3d2a';
}

// 波形を min/max の縦線で描く
function drawWave(data, { from = 0, to = data.length, markFrom, markTo } = {}) {
  const g = sizeCanvas();
  const { width: w, height: h } = g.canvas;
  g.clearRect(0, 0, w, h);
  const ink = inkColor();
  const len = Math.max(1, to - from);
  const mid = h / 2;
  let peak = 0;
  for (let i = from; i < to; i++) peak = Math.max(peak, Math.abs(data[i]));
  const scale = peak > 0 ? (h * 0.46) / Math.max(peak, 0.05) : 0;
  const dpr = window.devicePixelRatio || 1;
  const step = Math.max(1, Math.round(2 * dpr));
  g.fillStyle = ink;
  for (let x = 0; x < w; x += step) {
    const a = from + Math.floor((x / w) * len), b = from + Math.floor(((x + step) / w) * len);
    let mn = 0, mx = 0;
    for (let i = a; i < b && i < to; i++) { const v = data[i]; if (v < mn) mn = v; if (v > mx) mx = v; }
    const y0 = mid - mx * scale, y1 = mid - mn * scale;
    g.fillRect(x, y0, Math.max(1, step - dpr), Math.max(dpr, y1 - y0));
  }
  if (markFrom !== undefined) {
    g.fillStyle = 'oklch(0.27 0.055 145 / 0.1)';
    const xa = ((markFrom - from) / len) * w, xb = ((markTo - from) / len) * w;
    g.fillRect(0, 0, xa, h);
    g.fillRect(xb, 0, w - xb, h);
  }
}

function clearScope() {
  const g = sizeCanvas();
  g.clearRect(0, 0, g.canvas.width, g.canvas.height);
  el.meter.style.width = '0%';
}

// ---------- 録音 ----------

// iPhone では、別のアプリやタブから戻ると AudioContext が止まったまま戻らないことがある。
// そのため録音のたびに作り直し、ページを離れたら閉じる。作るのは必ずボタンを押した直後（同期的に）。
function dropContext() {
  const c = state.ctx;
  state.ctx = null;
  if (c && c.state !== 'closed') c.close().catch(() => {});
}

function freshContext() {
  dropContext();
  const ctx = new AC();
  state.ctx = ctx;
  ctx.resume().catch(() => {});
  return ctx;
}

async function ensureContext() {
  let ctx = state.ctx;
  if (!ctx || ctx.state === 'closed' || ctx.state === 'interrupted') ctx = freshContext();
  if (ctx.state !== 'running') await Promise.race([ctx.resume().catch(() => {}), wait(800)]);
  return ctx;
}

async function startRecording({ retry = false } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    setMode('error', 'NO MIC', 'このページでは録音できません。HTTPS のページで開くか、「ファイル」から音声を選んでください。');
    return;
  }
  stopPlayback();
  let ctx;
  try {
    ctx = freshContext(); // ボタンを押した流れのまま作る（iPhone で音が止まったままになるのを防ぐ）
  } catch {
    setMode('error', 'ERROR', '音声の処理を開始できませんでした。ページを読み込み直してください。');
    return;
  }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
  } catch (err) {
    const denied = err && (err.name === 'NotAllowedError' || err.name === 'SecurityError');
    setMode('error', 'NO MIC', denied
      ? 'マイクの使用が許可されていません。ブラウザの設定でこのページにマイクを許可してください。'
      : 'マイクが見つかりませんでした。接続を確かめるか、「ファイル」から音声を選んでください。');
    return;
  }
  if (state.ctx !== ctx) { stream.getTracks().forEach((t) => t.stop()); return; } // 許可を待つ間にページを離れた
  if (ctx.state !== 'running') await Promise.race([ctx.resume().catch(() => {}), wait(800)]);

  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  const rec = {
    stream, src, proc, sink, chunks: [], total: 0, sr: ctx.sampleRate,
    floor: null, floorSamples: [], onset: false, peak: 0, silent: 0, maxAbs: 0,
    view: new Float32Array(Math.round(ctx.sampleRate * 1.5)), viewPos: 0,
  };
  state.rec = rec;

  // 音が届かない（処理が始まらない、または無音のゼロだけが届く）なら、作り直して一度だけやり直す
  rec.watchdog = setTimeout(() => {
    if (state.rec !== rec || rec.maxAbs > 0) return;
    abortRecording();
    if (!retry) startRecording({ retry: true });
    else setMode('error', 'NO INPUT', 'マイクの音が届きませんでした。もう一度 REC を押してください。直らなければページを読み込み直してください。');
  }, 1500);

  proc.onaudioprocess = (e) => {
    if (state.rec !== rec) return;
    const d = new Float32Array(e.inputBuffer.getChannelData(0));
    for (let i = 0; i < d.length; i += 16) { const a = Math.abs(d[i]); if (a > rec.maxAbs) rec.maxAbs = a; }
    rec.chunks.push(d);
    rec.total += d.length;
    let s = 0;
    for (let i = 0; i < d.length; i++) s += d[i] * d[i];
    const rms = Math.sqrt(s / d.length);

    // 最初の0.25秒で部屋の雑音の大きさを測る
    if (rec.floor === null) {
      rec.floorSamples.push(rms);
      if (rec.total > rec.sr * 0.25) rec.floor = Math.max(0.002, ...rec.floorSamples);
    } else if (!rec.onset && rms > Math.max(0.012, rec.floor * 4)) {
      rec.onset = true;
    }
    if (rec.onset) {
      rec.peak = Math.max(rec.peak, rms);
      rec.silent = rms < Math.max(rec.floor * 2, rec.peak * 0.06) ? rec.silent + d.length : 0;
    }

    // 表示用の流れる波形とメーター
    for (let i = 0; i < d.length; i++) { rec.view[rec.viewPos] = d[i]; rec.viewPos = (rec.viewPos + 1) % rec.view.length; }
    const db = 20 * Math.log10(rms + 1e-9);
    el.meter.style.width = `${Math.max(0, Math.min(100, ((db + 60) / 60) * 100))}%`;
    const ordered = new Float32Array(rec.view.length);
    ordered.set(rec.view.subarray(rec.viewPos));
    ordered.set(rec.view.subarray(0, rec.viewPos), rec.view.length - rec.viewPos);
    drawWave(ordered);

    const sec = rec.total / rec.sr;
    el.clock.textContent = sec.toFixed(2);
    if (rec.onset && rec.silent > rec.sr * TAIL_SILENCE_SEC) stopRecording();
    else if (rec.onset && sec > MAX_REC_SEC + 0.5) stopRecording();
    else if (!rec.onset && sec > WAIT_SEC) stopRecording({ heard: false });
  };

  src.connect(proc);
  proc.connect(sink);
  sink.connect(ctx.destination);

  el.recBtn.setAttribute('aria-pressed', 'true');
  el.recLabel.textContent = 'STOP';
  setMode('rec', 'REC', '録音中');
}

// 録音をやめて、マイクと処理を片付ける。録れた音は返さない。
function teardown(rec) {
  clearTimeout(rec.watchdog);
  rec.proc.onaudioprocess = null;
  try { rec.src.disconnect(); rec.proc.disconnect(); rec.sink.disconnect(); } catch {}
  rec.stream.getTracks().forEach((t) => t.stop());
  el.recBtn.setAttribute('aria-pressed', 'false');
  el.recLabel.textContent = 'REC';
  el.meter.style.width = '0%';
}

function abortRecording() {
  const rec = state.rec;
  if (!rec) return;
  state.rec = null;
  teardown(rec);
}

function stopRecording({ heard = true } = {}) {
  const rec = state.rec;
  if (!rec) return;
  state.rec = null;
  teardown(rec);

  if (!heard || !rec.onset) {
    setMode('error', 'NO SOUND', '音が聞こえませんでした。マイクに近づいて、もう一度録音してください。');
    return;
  }
  const all = new Float32Array(rec.total);
  let o = 0;
  for (const c of rec.chunks) { all.set(c, o); o += c.length; }
  if (state.listen && words.ready) {
    setMode('busy', 'LISTEN', '言葉を認識中');
    el.recBtn.disabled = true;
    transcribe(all, rec.sr).then((text) => loadSamples(all, rec.sr, { transcript: text }));
  } else {
    loadSamples(all, rec.sr);
  }
}

// ---------- 言葉の認識（オンにしたときだけ。端末内の Whisper で、音声は外に出ない） ----------

const words = { worker: null, ready: false, failed: false, pending: new Map(), seq: 0, loaded: {}, };

function startWords() {
  if (words.worker || words.failed) return;
  try {
    words.worker = new Worker(new URL('./words-worker.js', import.meta.url), { type: 'module' });
  } catch {
    words.failed = true;
    showListenState();
    return;
  }
  words.worker.onmessage = ({ data }) => {
    if (data.type === 'progress') {
      words.loaded[data.file] = [data.loaded, data.total];
      showListenState();
    } else if (data.type === 'ready') {
      words.ready = true;
      showListenState();
    } else if (data.type === 'text' || data.type === 'error') {
      const done = words.pending.get(data.id);
      words.pending.delete(data.id);
      if (data.type === 'error' && !words.ready) { words.failed = true; words.worker.terminate(); words.worker = null; showListenState(); }
      done?.(data.type === 'text' ? data.text : '');
    }
  };
  words.worker.onerror = () => { words.failed = true; words.worker = null; showListenState(); };
  words.worker.postMessage({ type: 'load' });
  showListenState();
}

function loadPercent() {
  const v = Object.values(words.loaded);
  if (!v.length) return 0;
  const [l, t] = v.reduce(([a, b], [x, y]) => [a + x, b + y], [0, 0]);
  return Math.floor((l / Math.max(t, 1)) * 100);
}

// 言葉ボタンの表示：読み込み中は進み具合、使えないときは押せない
function showListenState() {
  const label = el.listenBtn.querySelector('span');
  el.listenBtn.setAttribute('aria-pressed', String(state.listen && !words.failed));
  el.listenBtn.disabled = words.failed;
  if (words.failed) label.textContent = '言葉 ×';
  else if (state.listen && !words.ready) label.textContent = `言葉 ${loadPercent()}%`;
  else label.textContent = '言葉';
  el.listenNote.hidden = !(state.listen && !words.ready && !words.failed);
}

function setListen(on) {
  state.listen = on;
  if (on) startWords();
  showListenState();
  try { localStorage.setItem('v2s-listen', on ? '1' : '0'); } catch {}
}

// Whisper は16kHzで受け取る。範囲ごとの平均で間引く（声の言葉を拾うには十分）。
function to16k(samples, sr) {
  if (sr === 16000) return samples;
  const n = Math.floor(samples.length * 16000 / sr);
  const out = new Float32Array(n);
  const r = sr / 16000;
  for (let i = 0; i < n; i++) {
    const a = Math.floor(i * r), b = Math.max(a + 1, Math.floor((i + 1) * r));
    let s = 0;
    for (let j = a; j < b && j < samples.length; j++) s += samples[j];
    out[i] = s / (b - a);
  }
  return out;
}

// 言葉でないものを捨てる。Whisper は無音や打撃音に「you」「[Music]」などを当てがちなため。
const NOT_WORDS = /^(you|thank you|thanks|thank you for watching|thanks for watching|bye|so|uh|um|hmm|mm|boom|bam|bum|dum|doom|dun|pow|pew|psh|pss|tss|ts|ch|chk|tick|ka|kah|ding|whoosh|swoosh|zap)$/;
function cleanTranscript(t) {
  const x = t.replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]*\*/g, ' ')
    .replace(/[^a-z' ]/gi, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
  return NOT_WORDS.test(x) ? '' : x;
}

function transcribe(samples, sr) {
  if (!words.worker || !words.ready) return Promise.resolve('');
  const id = ++words.seq;
  const audio = to16k(samples, sr);
  return Promise.race([
    new Promise((res) => {
      words.pending.set(id, res);
      words.worker.postMessage({ type: 'run', id, audio }, [audio.buffer]);
    }),
    wait(10000).then(() => { words.pending.delete(id); return ''; }),
  ]).then(cleanTranscript);
}

// ---------- 解析と結果 ----------

export function loadSamples(samples, sr, { transcript = '' } = {}) {
  state.transcript = transcript;
  setMode('busy', 'ANALYZE', '解析中');
  el.recBtn.disabled = true;
  // 表示を先に更新してから重い処理をする
  requestAnimationFrame(() => setTimeout(() => {
    try {
      runAnalysis(samples, sr);
    } finally {
      el.recBtn.disabled = false;
    }
  }, 0));
}

function runAnalysis(samples, sr) {
  const f = analyze(samples, sr);
  state.samples = samples;
  state.sr = sr;
  if (!f.ok) {
    state.features = null;
    state.view = null;
    el.playBtn.disabled = true;
    setSendEnabled(false);
    setMode('error', f.reason === 'quiet' ? 'TOO QUIET' : 'TOO SHORT',
      f.reason === 'quiet' ? '音が小さすぎました。マイクに近づいて、もう一度。' : '音が短すぎました。もう少しはっきり鳴らしてもう一度。');
    drawWave(samples);
    return;
  }
  state.features = f;
  state.ranked = adjust(classify(f, { hasWords: /[a-z]/.test(state.transcript) }), f);
  state.phrase = state.transcript;
  state.remembered = false;
  prepareAudio(samples, sr, f);
  el.playBtn.disabled = false;
  const pad = Math.round(sr * 0.08);
  state.view = {
    from: Math.max(0, f.trim.start - pad), to: Math.min(samples.length, f.trim.end + pad),
    markFrom: f.trim.start, markTo: f.trim.end,
  };
  drawWave(samples, state.view);
  setMode('result', 'RESULT', `判定：${CATEGORIES[state.ranked[0].id].ja}`);
  el.phrase.value = state.phrase;
  selectCategory(state.ranked[0].id, { reveal: true });
  el.controls.hidden = false;
}

function fmtHz(hz) {
  return hz >= 1000 ? `${(hz / 1000).toFixed(1)} kHz` : `${Math.round(hz)} Hz`;
}
function fmtMs(s) {
  return s >= 1 ? `${s.toFixed(2)} s` : `${Math.round(s * 1000)} ms`;
}
function fmtNote(f) {
  const n = f.voiced > 0.3 ? noteOf(f.pitch) : null;
  return n ? `${n.name}${n.octave}` : '—';
}
function fmtMotion(f) {
  const oct = Math.abs(f.centroidSlope) > Math.abs(f.pitchSlope / 12) ? f.centroidSlope : f.pitchSlope / 12;
  if (oct > 0.4) return `上昇 ${oct.toFixed(1)}oct`;
  if (oct < -0.4) return `下降 ${(-oct).toFixed(1)}oct`;
  return '一定';
}

// 分類ごとに、検索の決め手になる値を並べる
function metricsFor(family, f) {
  switch (family) {
    case 'tonal': return [['音程', fmtNote(f)], ['長さ', fmtMs(f.duration)], ['明るさ', fmtHz(f.centroid)], ['立ち上がり', fmtMs(f.attack)]];
    case 'fx': return [['変化', fmtMotion(f)], ['長さ', fmtMs(f.duration)], ['明るさ', fmtHz(f.centroid)], ['音程', fmtNote(f)]];
    case 'vocal': return [['声の高さ', fmtNote(f)], ['長さ', fmtMs(f.duration)], ['音節', String(f.onsets)], ['音程の動き', `${f.pitchStd.toFixed(1)} 半音`]];
    default: return [['明るさ', fmtHz(f.centroid)], ['長さ', fmtMs(f.duration)], ['立ち上がり', fmtMs(f.attack)], ['音程', fmtNote(f)]];
  }
}

function selectCategory(id, { reveal = false } = {}) {
  const f = state.features;
  state.category = id;
  const cat = CATEGORIES[id];
  el.typeEn.textContent = cat.label;
  el.typeJa.textContent = cat.ja === cat.label ? '' : cat.ja;
  el.clock.textContent = FAMILIES.find((x) => x.id === cat.family).ja;
  el.metrics.replaceChildren(...metricsFor(cat.family, f).map(([k, v]) => {
    const d = document.createElement('div');
    const dt = document.createElement('dt'); dt.textContent = k;
    const dd = document.createElement('dd'); dd.textContent = v;
    d.append(dt, dd);
    return d;
  }));

  const note = f.voiced > 0.3 ? noteOf(f.pitch) : null;
  // 音色タグは重ねると0件になりやすいので、既定でオンにするのは一番確かな1つだけ（声域は別枠でオン）
  const desc = describe(f, id);
  const first = desc.find((w) => !w.always);
  state.words = desc.map((w) => ({ ...w, on: Boolean(w.always) || w === first }));
  state.key = note && KEYED.has(id) ? note.name : null;
  state.keyOn = true;

  el.readout.hidden = false;
  el.hints.hidden = true;
  if (reveal) {
    el.readout.classList.remove('reveal');
    void el.readout.offsetWidth;
    el.readout.classList.add('reveal');
  }
  renderControls();
}

function makeKey(label, attrs = {}) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'key';
  b.textContent = label;
  for (const [k, v] of Object.entries(attrs)) b.setAttribute(k, v);
  return b;
}

function renderControls() {
  const family = CATEGORIES[state.category].family;

  // 分類：判定した分類が選ばれた状態。押すと、その分類でいちばん近い種類に切り替える。
  el.familyKeys.replaceChildren(...FAMILIES.map((fam) => {
    const b = makeKey(fam.ja, { 'aria-pressed': String(fam.id === family) });
    b.classList.add('family');
    b.addEventListener('click', () => {
      if (fam.id === family) return;
      selectCategory(state.ranked.find((r) => r.family === fam.id).id);
    });
    return b;
  }));

  // 種類：この分類の中で、確からしい順にすべて並べる
  el.typeKeys.replaceChildren(...state.ranked.filter((r) => r.family === family).map((r) => {
    const b = makeKey(CATEGORIES[r.id].ja, { 'aria-pressed': String(r.id === state.category) });
    b.addEventListener('click', () => selectCategory(r.id));
    return b;
  }));

  // ボイスのときだけ、言葉の欄を出す
  el.phraseGroup.hidden = family !== 'vocal';

  // 特徴（キーワード・声域・キー）。何もなければ段ごと出さない。
  const keys = state.words.map((w) => {
    const b = makeKey(w.ja, { 'aria-pressed': String(w.on) });
    b.addEventListener('click', () => { w.on = !w.on; b.setAttribute('aria-pressed', String(w.on)); updateLink(); });
    return b;
  });
  if (state.key) {
    const b = makeKey(`キー ${state.key}`, { 'aria-pressed': String(state.keyOn) });
    b.addEventListener('click', () => { state.keyOn = !state.keyOn; b.setAttribute('aria-pressed', String(state.keyOn)); updateLink(); });
    keys.push(b);
  }
  el.wordKeys.replaceChildren(...keys);
  el.wordGroup.hidden = keys.length === 0;

  // ジャンル（もう一度押すと解除）
  el.genreKeys.replaceChildren(...GENRES.map((g) => {
    const b = makeKey(g.label, { 'aria-pressed': String(state.genre === g.id) });
    b.addEventListener('click', () => { state.genre = state.genre === g.id ? null : g.id; renderControls(); });
    return b;
  }));
  updateLink();
}

function setSendEnabled(on, href = '#') {
  el.sendBtn.href = href;
  el.sendBtn.setAttribute('aria-disabled', String(!on));
  if (on) el.sendBtn.removeAttribute('tabindex'); else el.sendBtn.setAttribute('tabindex', '-1');
}

function updateLink() {
  if (!state.category) return;
  const tags = state.words.filter((w) => w.on).map((w) => w.tag);
  const q = [];
  if (CATEGORIES[state.category].family === 'vocal' && state.phrase.trim()) q.push(state.phrase.trim());
  const key = state.key && state.keyOn ? state.key : null;
  setSendEnabled(true, buildSpliceUrl({ category: state.category, words: q, tags, genre: state.genre, key }));
}

// ---------- 再生 ----------
// <audio> で鳴らす。iPhone で受話口から鳴る・止まった AudioContext に引きずられる、を避けるため。

const player = new Audio();
player.preload = 'auto';
let playhead = 0;

function wavBlob(data, sr) {
  const buf = new ArrayBuffer(44 + data.length * 2);
  const v = new DataView(buf);
  const str = (o, t) => { for (let i = 0; i < t.length; i++) v.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); v.setUint32(4, 36 + data.length * 2, true); str(8, 'WAVE');
  str(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sr, true); v.setUint32(28, sr * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, 'data'); v.setUint32(40, data.length * 2, true);
  let peak = 0;
  for (let i = 0; i < data.length; i++) peak = Math.max(peak, Math.abs(data[i]));
  const gain = peak > 0 ? Math.min(8, 0.9 / peak) : 1; // 小さく録れても聞こえるよう揃える
  for (let i = 0; i < data.length; i++) v.setInt16(44 + i * 2, Math.max(-1, Math.min(1, data[i] * gain)) * 0x7fff, true);
  return new Blob([buf], { type: 'audio/wav' });
}

function prepareAudio(samples, sr, f) {
  stopPlayback();
  if (state.audioUrl) URL.revokeObjectURL(state.audioUrl);
  const pad = Math.round(sr * 0.03);
  const a = Math.max(0, f.trim.start - pad), b = Math.min(samples.length, f.trim.end + pad);
  state.audioFrom = a;
  state.audioUrl = URL.createObjectURL(wavBlob(samples.subarray(a, b), sr));
  player.src = state.audioUrl;
}

function stopPlayback() {
  cancelAnimationFrame(playhead);
  if (!player.paused) player.pause();
  if (state.view && state.samples) drawWave(state.samples, state.view);
}

function drawPlayhead() {
  if (!state.view || !state.samples) return;
  drawWave(state.samples, state.view);
  const g = el.scope.getContext('2d');
  const { from, to } = state.view;
  const i = state.audioFrom + player.currentTime * state.sr;
  const x = ((i - from) / Math.max(1, to - from)) * g.canvas.width;
  g.fillStyle = inkColor();
  g.fillRect(Math.round(x), 0, Math.max(1, Math.round(window.devicePixelRatio || 1)), g.canvas.height);
  if (!player.paused && !player.ended) playhead = requestAnimationFrame(drawPlayhead);
  else drawWave(state.samples, state.view);
}

async function play() {
  if (!state.features || !state.audioUrl) return;
  stopPlayback();
  player.currentTime = 0;
  try {
    await player.play();
    playhead = requestAnimationFrame(drawPlayhead);
  } catch {
    setMode('error', 'NO PLAY', '再生できませんでした。消音モードを切るか、音量を上げてからもう一度押してください。');
  }
}

// ---------- ファイル ----------

async function loadFile(file) {
  if (!file) return;
  setMode('busy', 'LOAD', '読み込み中');
  try {
    const ctx = await ensureContext();
    const audio = await ctx.decodeAudioData(await file.arrayBuffer());
    const n = Math.min(audio.length, Math.round(audio.sampleRate * (MAX_REC_SEC + 2)));
    const mono = new Float32Array(n);
    for (let ch = 0; ch < audio.numberOfChannels; ch++) {
      const d = audio.getChannelData(ch);
      for (let i = 0; i < n; i++) mono[i] += d[i] / audio.numberOfChannels;
    }
    let transcript = '';
    if (state.listen && words.ready) {
      setMode('busy', 'LISTEN', '言葉を認識中');
      transcript = await transcribe(mono, audio.sampleRate);
    }
    loadSamples(mono, audio.sampleRate, { transcript });
  } catch {
    setMode('error', 'ERROR', 'このファイルは読み込めませんでした。WAV、MP3、M4A などの音声ファイルを選んでください。');
  }
}

// ---------- つなぐ ----------

el.recBtn.addEventListener('click', () => {
  if (state.rec) stopRecording();
  else startRecording();
});
el.playBtn.addEventListener('click', play);
// 結果の波形を押しても鳴らせる
el.scope.parentElement.addEventListener('click', () => { if (el.unit.dataset.phase === 'result') play(); });
// Splice へ進んだ判定を、この端末の例として覚える（1回の録音につき1度）
el.sendBtn.addEventListener('click', () => {
  if (state.features && state.category && !state.remembered) { remember(state.features, state.category); state.remembered = true; }
});
// ページを離れたら録音をやめ、AudioContext を閉じる。戻ってきたら次の REC で作り直す。
function leave() {
  if (state.rec) { abortRecording(); setMode('standby', 'STANDBY', ''); }
  stopPlayback();
  dropContext();
}
document.addEventListener('visibilitychange', () => { if (document.hidden) leave(); });
window.addEventListener('pagehide', leave);
window.addEventListener('pageshow', (e) => { if (e.persisted) { dropContext(); el.recBtn.disabled = false; } });
el.fileInput.addEventListener('change', () => { loadFile(el.fileInput.files[0]); el.fileInput.value = ''; });
el.phrase.addEventListener('input', () => { state.phrase = el.phrase.value; updateLink(); });
el.phrase.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.phrase.blur(); });
if ('Worker' in window && typeof WebAssembly === 'object') {
  el.listenBtn.hidden = false;
  el.listenBtn.addEventListener('click', () => setListen(!state.listen));
  let saved = '0';
  try { saved = localStorage.getItem('v2s-listen') ?? '0'; } catch {}
  setListen(saved === '1');
}
window.addEventListener('resize', () => {
  if (state.view && state.samples) drawWave(state.samples, state.view);
});
clearScope();
