# 声マネでワンショット検索（Splice 非公式）

声マネを録音して種類を判定し、Splice のワンショット検索を開くスマホ向けWebアプリ。
録音・判定・言葉の認識はすべて端末内で行う。https://iwai-ddndn.github.io/voice2splice/

## 使っているデータ・モデル

- ドラム4種類の判定の重み（`js/drum-model.js`）は、次のデータセットから学習した：
  Alejandro Delgado, Amateur Vocal Percussion Dataset (version 4, 2021), CC BY 4.0, doi:10.5281/zenodo.3250230
  （論文：A New Dataset for Amateur Vocal Percussion Analysis, arXiv:2009.11737）
  重みはこのデータから学習したもので、データセット本体は含まない。
- 言葉の認識：Whisper tiny.en（OpenAI、MIT）を ONNX にした onnx-community/whisper-tiny.en を Transformers.js で実行。

Splice とは無関係の非公式ツールです。
