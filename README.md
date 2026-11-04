# ga-click-audit

ページ上のクリックできる要素を1つずつ自動でクリックし、**GTM経由で送られたGA4イベント**を捕まえて**ホワイトリストと照合**します。結果は、クリック箇所に印を付けたキャプチャ付きのHTMLレポートで出力します。

手動のログ確認（DevToolsでクリック→Networkを目視）を置き換えるためのツールです。

## できること

- クリック対象の自動収集（CSSセレクタで指定）と、番号付きの印を入れたキャプチャ
- GA4送信（`/g/collect`）をイベント単位に分解（バッチ送信の複数行にも対応）
- ホワイトリスト照合: 未登録イベント / 必須パラメータ欠け / 登録外パラメータ / 値の制約違反
- 1クリックでの重複送信の検出
- **遷移時の取りこぼしの検出**（下記）
- `gtm.click` / `gtm.linkClick` の有無から「トリガーは動いたがタグが無い」と「クリックリスナーが動いていない」を区別
- 本番データを汚さないよう、GA4への送信は捕まえた後に止める（初期設定）

## 遷移時の取りこぼし

リンククリックでGA4のイベントが見えないとき、原因は2通りあります。

| | 何が起きているか | 実データ |
|---|---|---|
| 観測側の見落とし | DevToolsのログが遷移で消えた等。送信自体は `sendBeacon` で届いている | 届いている |
| **送信前にページが閉じた** | GTMのタグが送信を組み立てる前に遷移した | **欠損** |

このツールは同じ要素を2つのモードでクリックして比べます。

- **通常モード**: 実際のユーザーと同じ条件（`normalRuns` 回）
- **遷移停止モード**: 遷移先の読み込みを止めて元のページを生かしたままにし、「本来送られるはずだった内容」を取る

通常モードでは欠けているのに遷移停止モードでは送られるイベントを「遷移で欠損」としてNGにします。監視はブラウザ全体（`BrowserContext`）に付け、ページ内でも `sendBeacon` / `fetch` / XHR / 画像ピクセルをフックしているので、観測側の見落としは起きにくい作りです。

GTMでこれが出た場合は、リンククリックトリガーの「タグの配信を待つ」を有効にすると直ることが多いです。

## 使い方

```bash
npm install
npx playwright install chromium
npm run audit -- path/to/audit.yml          # --headed でブラウザ表示 / --only 3,5 で対象を絞る
```

レポートは `output` に `index.html`（画像埋め込みの単体HTML）と `results.json` で出ます。NGが1件でもあると終了コード1になります（CIで使えます）。

### デモ

同梱のデモサイト（GTMもどき）で一通りの判定を確認できます。

```bash
npm run demo
open demo/report/index.html
```

## 設定ファイル（audit.yml）

```yaml
url: https://example.com/
whitelist: ./whitelist.yml
output: ./report

targets:
  selector: "a, button, [role=button]"   # クリック対象
  exclude: [".cookie-banner *"]          # 除外
  max: 100

collect:
  pathPatterns: ["/g/collect$"]          # サーバーサイドGTM（自社ドメイン）もパスで拾う
dataLayerName: dataLayer
settleMs: 500                            # 読み込み後、GTMを待つ時間
waitAfterClickMs: 1500                   # クリック後に送信を待つ時間
normalRuns: 2                            # 通常モードの回数（欠損はたまにしか起きないので複数回推奨）
concurrency: 4
blockSend: true                          # GA4への送信を止める
ignoreEvents: [page_view, user_engagement, session_start, first_visit, scroll]
viewport: { width: 1280, height: 800 }
```

## ホワイトリスト（whitelist.yml）

```yaml
globalParams: []            # 全イベント共通で許可（GTMの設定タグで付けるもの等）
allowUnlistedParams: false

events:
  click_cta:
    required: [cta_name]
    optional: [section]
    values:
      cta_name: [download, favorite]       # 候補リスト
  outbound_click:
    required: [link_url]
    values:
      link_url: { pattern: "^https://" }   # 正規表現
```

## 制約（今後の課題）

- 対象は1ページのクリック直後の状態のみ。モーダル内・ホバーメニュー・ログイン後の要素は、操作手順を書くシナリオ機能が必要
- 要素ごとにページを読み込み直すので、ページ数×要素数×実行回数に比例して時間がかかる
- `items`（eコマースの `pr1` 等）の検査は未対応
- 自分が管理するサイトにのみ使ってください
