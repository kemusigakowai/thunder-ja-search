# Thunder JA Search 配布物の確認方法

ATN（Thunderbird Add-ons）審査および配布物の再現性確認用の手順です。

## ビルドとチェックサムの照合

Node.js 20.19 以上を使用し、リポジトリ直下で以下を実行します。

```sh
npm ci
npm run package
(cd artifacts && sha256sum -c thunder-ja-search-0.18.2.xpi.sha256)
unzip -p artifacts/thunder-ja-search-0.18.2.xpi sqlite/sqlite3.wasm | sha256sum
sha256sum node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm
```

## 同梱する SQLite WASM と読み仮名辞書

- SQLite は公式 npm パッケージ `@sqlite.org/sqlite-wasm@3.54.1-build1` を使用します。バージョンと配布物の integrity は `package-lock.json` で固定しています。
- `tools/build.mjs` が配布元の WASM をそのままコピーするため、上記 2 つの SHA-256 はともに `b8a92a19f441a90ff2339fe988fbe317c4adf3ed844096f12aee04aa72d58257` になります。
- Storage Worker の JavaScript は `tools/build.mjs` が esbuild でバンドルします。
- 読み仮名辞書は `kuromoji` に含まれる IPADIC から `tools/build-reading-dictionary.mjs` が業務語・元号・法人格の読みを補って TSV 形式で生成します。

## CSP とセキュリティ

- `public/manifest.json` の `script-src 'self' 'wasm-unsafe-eval'` は、拡張内の専用 Worker が同梱の SQLite WASM を初期化するために必要です。接続先と Worker の読み込み元はこの拡張自身に制限しています。
- Storage Worker は SQLite の OPFS SAHPool VFS を使用します（利用できない環境では IndexedDB にフォールバックします）。
- メール本文は抽出済みのプレーンテキストを画面に表示し、一致範囲を `<mark>` 要素で強調します。メール HTML をプレビュー用の文書として読み込むことはありません。

## データ保存と権限

- フォルダー選択、読み・別名、検索対象のメール本文と索引はすべて利用者のプロファイル内に保存します。
- Thunderbird のメール API はフォルダーの列挙、ヘッダー・本文の読み取り、選択したメールを開くために使用します。
- 任意のアドレス帳権限（`addressBooks`）は、利用者が連絡先検索を有効にしたときにだけ要求し、無効化時は保存した連絡先データと権限を削除します。
- 検索画面とバックグラウンドでは SQLite 用の通信ポートを分けています。全体の構成と権限・保存範囲の扱いは[アーキテクチャ設計](design.md)を参照してください。
