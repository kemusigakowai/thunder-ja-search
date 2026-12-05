# v0.18.0 仕様・変更まとめ

外部仕様（DOM ID・i18n キー・ストレージスキーマ・検索結果）を変えずに、検索パフォーマンスの改善と内部構造のリファクタリングを実施した。

## 1. パフォーマンス最適化

1. **本文領域解析の高速化 (`src/search/body-regions.ts`)**
   - `excludeQuotes` / `excludeSignatures` が無効かつヘッダー・URL を含まない本文では `eligibleBody()` が `literalText` をそのまま返すゼロアロケーション高速パスを追加した。
   - `excludeSignatures` が無効な場合、署名ブロック解析（`fencedSignatures`・`signatureStart`）をスキップする `matchBodyRegions()` を導入した。
   - `>` を含まない本文での引用行正規表現、`://` を含まない本文での URL 正規表現をスキップするようにした。

2. **ヘッダー限定検索での本文解凍スキップ (`src/storage/sqlite/sqlite-payload.ts`, `sqlite-index.ts`, `sqlite-client.ts`, `sqlite-read-operations.ts`, `sqlite-reader.ts`, `src/workers/search-worker-host.ts`)**
   - クエリが本文・添付・ファイル名を対象にしない場合、`headerOnly: true` で `doc_no` と `header_text` のみを読み出し、`payload` の zlib 解凍を省略した。
   - 表示ページおよびスニペットが必要な候補だけを後から hydrate する。

3. **SQLite 候補クエリの簡素化 (`src/storage/sqlite/sqlite-index.ts`)**
   - `pending_grams` が空のときは `UNION ALL SELECT doc_no FROM pending_grams` を省略するよう `hasPendingGrams` キャッシュを導入した。

4. **定期ステータス確認の軽量化 (`src/background/runtime-router.ts`, `src/ui/search/search-page-controller.ts`)**
   - `app.initialize` に `refreshFolders?: boolean` オプションを追加し、定期ポーリングでは `{ refreshFolders: false }` を渡して `messenger.accounts.list(true)` とフォルダーラベル再取得を省略するようにした。

## 2. CSS トークンの分離

- 共通のカラー・シャドウ変数を `public/styles/tokens.css` に集約し、`public/search.html` と `public/options.html` から `main.css` より先に読み込むようにした。
- `#clear-index` の危険色も `--danger` トークンに統一した。

## 3. 大規模クラスの分割

- **検索ワーカー (`src/workers/`)**: `search-worker-host.ts` からリクエスト検証・型定義を `search-request-decoder.ts` へ、結果の hydrate 処理を `thread-hydrator.ts` へ分離した。
- **検索ページコントローラー (`src/ui/search/`)**: `search-page-controller.ts` から先読み検索のライフサイクルを `search-prefetch.ts` へ、同期状態のポーリング・通知・初回同期中自動更新制御を `sync-status-monitor.ts` へ分離した。
- **インデックス調整 (`src/services/`)**: `index-coordinator.ts` からフォルダー移動・選択解除フォルダー削除処理を `folder-scope-migration.ts` へ分離した。

## 4. `src/storage/` のディレクトリ整理

- `src/storage/sqlite/`: SQLite 実装 11 ファイルを移動。
- `src/storage/legacy-idb/`: 旧 IndexedDB 実装 8 ファイルを移動。
- `src/storage/`: 共通ファサードおよび共有ユーティリティ 11 ファイルをルートに維持。
