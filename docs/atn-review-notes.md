# Thunder JA Search 配布物の確認方法

Node.js 20.19以上を使用し、リポジトリ直下で以下を実行します。

```sh
npm ci
npm run package
(cd artifacts && sha256sum -c thunder-ja-search-0.17.9.xpi.sha256)
unzip -p artifacts/thunder-ja-search-0.17.9.xpi sqlite/sqlite3.wasm | sha256sum
sha256sum node_modules/@sqlite.org/sqlite-wasm/dist/sqlite3.wasm
```

SQLiteは公式npmパッケージ `@sqlite.org/sqlite-wasm@3.54.1-build1` を使います。バージョンと配布物のintegrityはpackage-lock.jsonで固定しています。tools/build.mjsが配布元のWASMをそのままコピーするため、上記2つのSHA-256はともに `b8a92a19f441a90ff2339fe988fbe317c4adf3ed844096f12aee04aa72d58257` です。Storage WorkerのJavaScriptは同スクリプトがesbuildでバンドルします。読み辞書はkuromojiに含まれるIPADICからtools/build-reading-dictionary.mjsでTSVを生成します。

manifest.jsonの `script-src 'self' 'wasm-unsafe-eval'` は、拡張内の専用Workerが同梱のSQLite WASMを初期化するために必要です。接続先とWorkerの読み込み元はこの拡張に制限しています。WorkerはSQLiteのOPFS SAHPool VFSを使用します。メール本文は抽出済みのテキストを画面に表示し、一致範囲をmark要素で強調します。メールHTMLをプレビュー用の文書として読み込むことはありません。

フォルダー選択、読み・別名、検索対象のメール本文と索引は利用者のプロファイル内に保存します。ThunderbirdのメールAPIはフォルダーの列挙、ヘッダー・本文の読み取り、選んだメールを開くために使用します。オプションのアドレス帳権限は、利用者が連絡先の照合を有効にしたときに使います。

検索画面とバックグラウンドではSQLite用の通信ポートを分けています。検索画面から使える操作と、権限・保存範囲の変更中に結果を返す条件は[0.17.0の仕様](spec-0.17.0.md)に記載しています。
