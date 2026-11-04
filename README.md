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
- 本番サイト向けの安全策: 許可したホスト以外への通信を遮断（広告を読み込まない）、クリック後の遷移を空ページに差し替え
- ホワイトリスト未指定でも動く（観測のみ）。観測結果から `whitelist.draft.yml` を自動生成
- SPA対応: URLが変わっても同じドキュメントからの送信はクリック由来として扱う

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

## GA4のバッチ送信への対処

gtag はイベントを数秒ためてから1回のPOSTにまとめて送ります（本文が1行1イベント）。そのままだと、次の2つが起きます。

- クリック直後に送信が出ず、待ち時間内に観測できない
- ページ読み込み時のイベントが、クリック後の送信に相乗りして「クリック由来」に見える

そこで、クリックの直前と待ち時間の終わりに「ページが隠れた」合図（`visibilitychange` / `pagehide`）を出して、たまっている送信を吐き出させます。実際のユーザーがタブを切り替えた・閉じたときと同じ動きです（`flushWaitMs` で調整、0で無効）。

## dataLayer の監視について

`dataLayer.push` は差し替えず、配列の増えた分を短い間隔で読むだけにしています。GTMコンテナが複数ある場合、各コンテナが `push` を順に包むため、外から `push` に手を入れると処理の連鎖を壊すためです。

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
whitelist: ./whitelist.yml               # 省略すると観測のみ（下書きを whitelist.draft.yml に出力）
output: ./report

targets:
  selector: "a, button, [role=button]"   # クリック対象
  exclude: [".cookie-banner *"]          # 除外
  max: 100

collect:
  pathPatterns: ["/g/collect$"]          # サーバーサイドGTM（自社ドメイン）もパスで拾う
network:
  allowHosts: [example.com, googletagmanager.com, google-analytics.com, analytics.google.com]
                                         # 指定するとそれ以外のホストへの通信を遮断（広告を読み込まない）
stubNavigation: true                     # 通常モードの遷移先を空ページに差し替える
dataLayerName: dataLayer
settleMs: 500                            # 読み込み後、GTMを待つ時間
waitAfterClickMs: 1500                   # クリック後に送信を待つ時間
flushWaitMs: 1000                        # 送信を吐き出させた後に待つ時間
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
- `stubNavigation` の空ページは実際の遷移先より速く読み込まれるので、遷移で欠損の判定は実際より厳しめ（通信が速い利用者で起きうる欠損）
- 自分が管理するサイトにのみ使ってください。広告を載せたページでは `network.allowHosts` で広告を読み込まないようにしてください（自動操作での広告表示・クリックは不正トラフィックになります）
