import { analyze, classify, describe, noteOf, CATEGORIES, FAMILIES, KEYED } from './classify.js';
import { buildSpliceUrl, GENRES } from './splice.js';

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
};

const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;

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

async function ensureContext() {
  if (!state.ctx) state.ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (state.ctx.state !== 'running') await state.ctx.resume();
  return state.ctx;
}

async function startRecording() {
  if (!navigator.mediaDevices?.getUserMedia) {
    setMode('error', 'NO MIC', 'このページでは録音できません。HTTPS のページで開くか、「ファイル」から音声を選んでください。');
    return;
  }
  let ctx;
  try {
    ctx = await ensureContext();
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

  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(2048, 1, 1);
  const sink = ctx.createGain();
  sink.gain.value = 0;
  const rec = {
    stream, src, proc, sink, chunks: [], total: 0, sr: ctx.sampleRate,
    floor: null, floorSamples: [], onset: false, peak: 0, silent: 0,
    view: new Float32Array(Math.round(ctx.sampleRate * 1.5)), viewPos: 0,
  };
  state.rec = rec;

  proc.onaudioprocess = (e) => {
    if (state.rec !== rec) return;
    const d = new Float32Array(e.inputBuffer.getChannelData(0));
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
  rec.speech = startSpeech();

  el.recBtn.setAttribute('aria-pressed', 'true');
  el.recLabel.textContent = 'STOP';
  setMode('rec', 'REC', '録音中');
}

function stopRecording({ heard = true } = {}) {
  const rec = state.rec;
  if (!rec) return;
  state.rec = null;
  rec.proc.onaudioprocess = null;
  rec.src.disconnect(); rec.proc.disconnect(); rec.sink.disconnect();
  rec.stream.getTracks().forEach((t) => t.stop());
  el.recBtn.setAttribute('aria-pressed', 'false');
  el.recLabel.textContent = 'REC';
  el.meter.style.width = '0%';

  if (!heard || !rec.onset) {
    rec.speech?.abort();
    setMode('error', 'NO SOUND', '音が聞こえませんでした。マイクに近づいて、もう一度録音してください。');
    return;
  }
  const all = new Float32Array(rec.total);
  let o = 0;
  for (const c of rec.chunks) { all.set(c, o); o += c.length; }
  if (rec.speech) {
    setMode('busy', 'LISTEN', '言葉を認識中');
    rec.speech.finish().then((text) => loadSamples(all, rec.sr, { transcript: text }));
  } else {
    loadSamples(all, rec.sr);
  }
}

// ---------- 言葉の認識（オンにしたときだけ） ----------

function startSpeech() {
  if (!state.listen || !Recognition) return null;
  let text = '', done;
  const finished = new Promise((r) => { done = r; });
  const r = new Recognition();
  r.lang = 'en-US';
  r.interimResults = false;
  r.maxAlternatives = 1;
  r.continuous = false;
  r.onresult = (e) => { text = [...e.results].map((x) => x[0].transcript).join(' ').trim(); };
  r.onend = () => done(text);
  r.onerror = () => {};
  try { r.start(); } catch { return null; }
  return {
    abort() { try { r.abort(); } catch {} },
    // 録音を止めてから結果を待つ。返事がなければ1.5秒で諦める。
    finish() {
      try { r.stop(); } catch {}
      return Promise.race([finished, new Promise((res) => setTimeout(() => res(text), 1500))]);
    },
  };
}

function setListen(on) {
  state.listen = on;
  el.listenBtn.setAttribute('aria-pressed', String(on));
  el.listenNote.hidden = !on;
  try { localStorage.setItem('v2s-listen', on ? '1' : '0'); } catch {}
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
    el.playBtn.disabled = true;
    setSendEnabled(false);
    setMode('error', f.reason === 'quiet' ? 'TOO QUIET' : 'TOO SHORT',
      f.reason === 'quiet' ? '音が小さすぎました。マイクに近づいて、もう一度。' : '音が短すぎました。もう少しはっきり鳴らしてもう一度。');
    drawWave(samples);
    return;
  }
  state.features = f;
  state.ranked = classify(f, { hasWords: /[a-z]/i.test(state.transcript) });
  state.phrase = state.transcript.toLowerCase();
  el.playBtn.disabled = false;
  const pad = Math.round(sr * 0.08);
  drawWave(samples, {
    from: Math.max(0, f.trim.start - pad), to: Math.min(samples.length, f.trim.end + pad),
    markFrom: f.trim.start, markTo: f.trim.end,
  });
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
  state.words = describe(f, id).map((w) => ({ ...w, on: true }));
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
  const on = state.words.filter((w) => w.on);
  const words = on.filter((w) => !w.tag).map((w) => w.word);
  const tags = on.filter((w) => w.tag).map((w) => w.tag);
  if (CATEGORIES[state.category].family === 'vocal' && state.phrase.trim()) words.unshift(state.phrase.trim());
  const key = state.key && state.keyOn ? state.key : null;
  setSendEnabled(true, buildSpliceUrl({ category: state.category, words, tags, genre: state.genre, key }));
}

// ---------- 再生 ----------

let playing = null;
async function play() {
  const f = state.features;
  if (!f || !state.samples) return;
  const ctx = await ensureContext();
  if (playing) { try { playing.stop(); } catch {} playing = null; }
  const pad = Math.round(state.sr * 0.03);
  const a = Math.max(0, f.trim.start - pad), b = Math.min(state.samples.length, f.trim.end + pad);
  const buf = ctx.createBuffer(1, b - a, state.sr);
  buf.copyToChannel(state.samples.subarray(a, b), 0);
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(ctx.destination);
  src.start();
  playing = src;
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
    loadSamples(mono, audio.sampleRate);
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
el.fileInput.addEventListener('change', () => { loadFile(el.fileInput.files[0]); el.fileInput.value = ''; });
el.phrase.addEventListener('input', () => { state.phrase = el.phrase.value; updateLink(); });
el.phrase.addEventListener('keydown', (e) => { if (e.key === 'Enter') el.phrase.blur(); });
if (Recognition) {
  el.listenBtn.hidden = false;
  el.listenBtn.addEventListener('click', () => setListen(!state.listen));
  let saved = '0';
  try { saved = localStorage.getItem('v2s-listen') ?? '0'; } catch {}
  setListen(saved === '1');
}
window.addEventListener('resize', () => {
  if (state.features && state.samples) {
    const f = state.features, pad = Math.round(state.sr * 0.08);
    drawWave(state.samples, { from: Math.max(0, f.trim.start - pad), to: Math.min(state.samples.length, f.trim.end + pad), markFrom: f.trim.start, markTo: f.trim.end });
  }
});
clearScope();
