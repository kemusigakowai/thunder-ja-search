# Thunder JA Search

<p align="left">
  <img src="public/icons/icon-128.png" alt="Thunder JA Search icon" width="72" height="72" />
</p>

**Thunder JA Search** は、Thunderbird で日本語のメールを素早く正確に探すための拡張機能です。  
日本語の 1 文字・2 文字・語の途中の部分一致、表記ゆれ・送り仮名・旧字体、かな・カナ、ローマ字入力、添付ファイル（PDF / DOCX / テキスト）の検索に対応しています。

- **対応環境**: Thunderbird 140.0 以降
- **ライセンス**: [MPL-2.0](LICENSE)

---

## 主な機能

- **日本語の部分一致検索**
  - 1 文字・2 文字や単語の途中でも取りこぼさずに検索できます。
  - **通常検索**: 全角／半角（NFKC）、大小文字、波ダッシュ（`〜`/`～`）、異体字・旧字体（[異体字対応表](docs/kanji-variants.md)）、よく使う業務語（69 組）の送り仮名ゆれ（「申し込み」↔「申込み」「申込」など）、カタカナ語尾の長音ゆれ（「プロバイダー」↔「プロバイダ」「ユーザーデータ」↔「ユーザデータ」など）、法人格略記（「株式会社」↔「(株)」/「㈱」など）を統一して照合します。
  - **かな・カナを区別しない**: 「がらす」で「がらす」「ガラス」「ｶﾞﾗｽ」をまとめて検索します。
  - **原文検索**: 表記や引用ヘッダーを含め、入力した文字列そのままを照合します。
  - **ローマ字検索**: `tanaka mitu` で件名・差出人・宛先の「田中」「見積」などを読みから探せます。長音は `me-ru` のように入力できます。
- **検索式と絞り込み**
  - スペース区切りの AND 検索、引用符フレーズ、除外（`除外：` / `差出人除外：`）、フィールド指定、期間・日付指定に対応しています。
  - フォルダー／アカウント、既読・未読、スター、添付有無、スレッド表示、並び順（新しい順／古い順／関連度順）で絞り込めます。
  - **Alt+Shift+J**（macOS は **Option+Shift+J**）で検索タブを開くか、既存の検索タブに切り替えます。メール一覧からは表示中のフォルダーを対象にし、その他のタブや独立したメッセージウィンドウから既存の検索タブに戻った場合は、入力と結果を保持します。
- **添付ファイル・連絡先・辞書登録**
  - PDF（テキスト層、最大 80 ページ）・DOCX・テキストファイル（UTF-8 / UTF-16 / Shift_JIS）の本文を検索できます。保存範囲は設定で「件名・差出人・宛先まで」「メール本文・添付ファイル名まで」「添付ファイルの中身まで」から選べます。
  - 任意権限でローカルアドレス帳の表示名・別名・読みを検索対象に追加できます。ユーザー独自の読み・別名辞書も登録できます。
- **プレビューとキーボード操作**
  - 検索結果を選びながら本文プレビューで一致箇所を確認でき、`F3` / `Shift+F3` で次・前の一致へ移動できます。本文中の HTTP・HTTPS の URL は既定のブラウザーで開けます。
  - 検索欄へのフォーカス（`/`・`Ctrl+K` / macOS は `⌘+K`）、結果一覧・スレッドの矢印キー移動、`Enter` でメールを開く操作に対応しています。

---

## 検索式の例

```text
会議　資料
件名：会議　日付：2026年12月1日
相手：田中　期間：今年
期間：令和7年度
開始日：R8/4/1　終了日：2026/12/31
見積　除外：広告
添付本文：校正
読み：こうがく
subject:"第1回 会議" from:tanaka@example.org
```

---

## プライバシー

- 検索用インデックスはすべて端末内（SQLite / IndexedDB）に保存し、**メール本文や検索語を外部サーバーへ送信しません**。
- IMAP フォルダーの本文取得時に、Thunderbird が設定済みのメールサーバーと通信する場合があります。
- 暗号化メールの復号本文は取得しません。
- 連絡先検索をオフにすると、保存した連絡先用データと権限をただちに削除します。

---

## インストール

詳しい手順（PowerShell / ターミナルの開き方、初回設定、トラブル対処）は[ユーザーガイド](docs/user-guide.md)を参照してください。

### スクリプトでインストール（推奨・Thunderbird を終了して実行）

最新の `.xpi` を [Releases](https://github.com/kemusigakowai/thunder-ja-search/releases) から自動取得・SHA-256 検証して、Thunderbird の既定プロファイルへ配置します。

**Windows（PowerShell）**

```powershell
irm https://raw.githubusercontent.com/kemusigakowai/thunder-ja-search/main/scripts/install.ps1 | iex
```

**macOS / Linux（ターミナル）**

```bash
curl -fsSL https://raw.githubusercontent.com/kemusigakowai/thunder-ja-search/main/scripts/install.sh | bash
```

完了後に Thunderbird を起動し、初回に有効化確認が表示された場合は「有効にする」を押してください。

### 手動インストール

1. [Releases](https://github.com/kemusigakowai/thunder-ja-search/releases) から `thunder-ja-search-<version>.xpi` をダウンロードします（macOS では Finder でダブルクリックして解凍しないようご注意ください）。
2. Thunderbird の「アドオンとテーマ」（Windows: `Ctrl+Shift+A` / macOS: `⌘+Shift+A`）を開き、右上の歯車メニューから **「ファイルからアドオンをインストール…」** を選んで `.xpi` ファイルを指定します。
3. ツールバーのアイコンから開き、初回設定で検索対象のフォルダーと保存範囲を選んで確定します。

---

## ビルド・テスト

Node.js 20.19 以上と npm が必要です。依存パッケージは `package-lock.json` で固定しています。

```bash
npm ci
npm run verify
```

`npm run verify` は以下を順に実行します。

1. `npm run format:check` — Prettier フォーマット確認
2. `npm run lint` — ESLint チェック
3. `npm run typecheck` — TypeScript 型検査（domain / background / ui / worker / test）
4. `npm test` — Vitest 自動テスト
5. `npm run package` — ビルド（`dist/`）および `.xpi` パッケージ生成（`artifacts/thunder-ja-search-<version>.xpi`）

個別にビルド・パッケージ生成を行う場合は `npm run build` / `npm run package` を使います。

---

## ディレクトリ構成

```text
src/
  background/   バックグラウンド処理・ランタイムルーター
  diagnostics/  パフォーマンス診断記録
  domain/       ドメインモデル・定数
  extraction/   MIME / HTML / 添付ファイル抽出
  protocols/    メッセージングプロトコル
  search/       クエリ解析・正規化・照合・スニペット・スレッド
  services/     同期調整・本文取得・連絡先・メール解決
  storage/      ストレージ共通ファサード
    sqlite/     SQLite (WASM) 検索インデックス実装
    legacy-idb/ 旧 IndexedDB 互換・移行実装
  thunderbird/  Thunderbird WebExtension API ラッパー
  ui/           検索画面・設定画面 UI
  workers/      検索・インデックス・SQLite Web Worker
public/         manifest.json・HTML・CSS・アイコン・ローカライズ
artwork/        アイコン原本（SVG・TikZ ソース）
scripts/        Windows / macOS・Linux 向けインストールスクリプト
tools/          ビルド・辞書生成・パッケージングスクリプト
tests/          ユニット・契約・統合テスト
docs/           ユーザーガイド・設計書・ATN 審査向け資料・異体字対応表
```

---

## ドキュメント

- [ユーザーガイド（インストール・初期設定・使い方・FAQ）](docs/user-guide.md)
- [アーキテクチャ設計](docs/design.md)
- [異体字対応表](docs/kanji-variants.md)
- [配布物・SQLite WASM 確認手順（ATN 審査向け）](docs/atn-review-notes.md)
- [変更履歴（CHANGELOG）](CHANGELOG.md)
- [サードパーティライセンス表記](THIRD-PARTY-NOTICES.txt)

---

## お問い合わせ・不具合報告

設定画面の「データ管理」→「診断情報を書き出す」で保存した JSON（メール本文や個人情報は含まれません）を添えて、GitHub Issues または [kemukowa@gmail.com](mailto:kemukowa@gmail.com) までご連絡ください。
