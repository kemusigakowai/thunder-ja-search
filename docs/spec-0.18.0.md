# v0.18.0 仕様・変更まとめ

検索結果・DOM ID・i18n キー・ストレージスキーマなどの外部仕様を維持したまま、検索パフォーマンスの改善、内部構造のリファクタリング、アイコン刷新、配布環境の整備を実施しました。

## 1. パフォーマンス最適化

1. **本文領域解析の高速化（`src/search/body-regions.ts`）**
   - `excludeQuotes` / `excludeSignatures` が無効かつヘッダー・URL を含まない本文では、`eligibleBody()` が全文範囲を直接返す高速パスを追加しました。
   - `excludeSignatures` が無効な場合に署名ブロック解析（`fencedSignatures`・`signatureStart`）を省略する `matchBodyRegions()` を導入しました。
   - `>` を含まない本文での引用行正規表現、`://` を含まない本文での URL 正規表現をスキップするようにしました。

2. **ヘッダー限定検索での本文解凍スキップ（`src/storage/sqlite/sqlite-payload.ts`, `sqlite-index.ts`, `sqlite-client.ts`, `sqlite-read-operations.ts`, `sqlite-reader.ts`, `src/workers/search-worker-host.ts`）**
   - クエリが本文・添付・ファイル名を対象にしない場合、`headerOnly: true` で `doc_no` と `header_text` のみを読み出し、`payload` の zlib 解凍を省略します。
   - 表示ページおよびスニペットが必要な候補だけを後から本文読み込み（hydrate）します。

3. **SQLite 候補クエリの簡素化（`src/storage/sqlite/sqlite-index.ts`）**
   - `pending_grams` が空のときは `UNION ALL SELECT doc_no FROM pending_grams` を省略するよう `hasPendingGrams` キャッシュを導入しました。

4. **定期ステータス確認の軽量化（`src/background/runtime-router.ts`, `src/ui/search/search-page-controller.ts`）**
   - `app.initialize` に `refreshFolders?: boolean` オプションを追加し、定期ポーリングでは `{ refreshFolders: false }` を渡して `messenger.accounts.list(true)` とフォルダーラベル再取得を省略するようにしました。

## 2. CSS トークンの分離

- 共通のカラー・シャドウ変数を `public/styles/tokens.css` に集約し、`public/search.html` と `public/options.html` から `main.css` より先に読み込むようにしました。
- `#clear-index` の危険色も `--danger` トークンに統一しました。

## 3. 大規模クラスとテストの整理

- **検索ワーカー（`src/workers/`）**: `search-worker-host.ts` からリクエスト検証・型定義を `search-request-decoder.ts` へ、結果の本文読み込み処理を `thread-hydrator.ts` へ分離しました。
- **検索画面コントローラー（`src/ui/search/`）**: `search-page-controller.ts` から先読み検索のライフサイクルを `search-prefetch.ts` へ、同期状態のポーリング・通知・初回同期中の自動更新制御を `sync-status-monitor.ts` へ分離しました。
- **インデックス調整（`src/services/`）**: `index-coordinator.ts` からフォルダー移動・選択解除フォルダー削除処理を `folder-scope-migration.ts` へ分離しました。
- **テスト整理（`tests/`）**: `controllers.test.ts` を `search-controller.test.ts` と `options-controller.test.ts`（共通ハーネス `controller-harness.ts`）へ分割し、`MessageResolver` と `posting-index.test.ts` の重複ケースを整理しました。

## 4. `src/storage/` のディレクトリ整理

- `src/storage/sqlite/`: SQLite 実装 11 ファイルを移動しました。
- `src/storage/legacy-idb/`: 旧 IndexedDB 実装 8 ファイルを移動しました。
- `src/storage/`: 共通ファサードおよび共有ユーティリティ 11 ファイルをルートに維持しています。

## 5. アイコン・配布環境の整備

- **アイコン刷新**: 封筒・虫眼鏡・朱色の「あ」を組み合わせた TikZ ベースのアイコン（16px 光学調整版を含む）を採用し、`artwork/` と `public/icons/` を更新しました。
- **インストールスクリプト**: Windows 向け `scripts/install.ps1` および macOS / Linux 向け `scripts/install.sh` を追加しました。
- **GitHub Actions**: CI 検証（`.github/workflows/ci.yml`）とタグ push による自動リリース（`.github/workflows/release.yml`）を追加しました。
