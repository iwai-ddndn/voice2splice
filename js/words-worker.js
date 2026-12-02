// 言葉の認識（Whisper tiny.en）を端末内で動かす。音声はこのワーカーの外にも、端末の外にも出ない。
// 初回だけモデル（約41MB）を Hugging Face から読み込み、以後はブラウザのキャッシュを使う。
import { pipeline, env } from 'https://cdn.jsdelivr.net/npm/@huggingface/transformers@4.3.2/dist/transformers.min.js';

env.allowLocalModels = false;

let asr = null;
function getAsr() {
  if (!asr) {
    asr = pipeline('automatic-speech-recognition', 'onnx-community/whisper-tiny.en', {
      dtype: 'q8',
      device: 'wasm',
      progress_callback: (p) => {
        if (p.status === 'progress' && p.total) self.postMessage({ type: 'progress', file: p.file, loaded: p.loaded, total: p.total });
      },
    }).catch((err) => { asr = null; throw err; });
  }
  return asr;
}

self.onmessage = async ({ data }) => {
  try {
    if (data.type === 'load') {
      await getAsr();
      self.postMessage({ type: 'ready' });
    } else if (data.type === 'run') {
      const run = await getAsr();
      const out = await run(data.audio);
      self.postMessage({ type: 'text', id: data.id, text: (out?.text ?? '').trim() });
    }
  } catch (err) {
    self.postMessage({ type: 'error', id: data.id, message: String(err?.message ?? err) });
  }
};
