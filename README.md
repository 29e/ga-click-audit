# ga-click-audit

ページ上のクリックできる要素を1つずつ自動でクリックし、**GTM経由で送られたGA4イベント**を捕まえて**ホワイトリストと照合**します。結果は、クリック箇所に印を付けたキャプチャ付きのHTMLレポートで出力します。

手動のログ確認（DevToolsでクリック→Networkを目視）を置き換えるためのツールです。Windows / Mac で動き、ブラウザの管理画面から操作します。

## はじめかた

必要なもの: [Node.js](https://nodejs.org/ja) 20 以上（LTS版を推奨）と Git。Windows でも Mac でも手順は同じです。

```bash
git clone https://github.com/29e/ga-click-audit.git
cd ga-click-audit
npm install
npm start
```

`npm start` でブラウザに管理画面（http://127.0.0.1:4780/）が開きます。終了するときはターミナルで `Ctrl+C`。

- **起動トークン**: 同じPCの別のプログラムから操作されないよう、管理画面は起動トークンを知っているブラウザだけが使えます。起動時にターミナルへ表示される `http://127.0.0.1:4780/?token=…` のURLで開いてください（一度開けば、そのブラウザでは以後そのまま使えます）。トークンは `data/server-token`（本人だけ読める）に保存され、再起動しても変わりません。環境変数 `GA_AUDIT_TOKEN` で固定もできます。このURLは他の人に教えないでください

- まずは管理画面の「デモを追加」→「監査を実行」で、同梱のデモサイトで一通りの動きを確認できます
- クリック操作に使うブラウザは、Playwright同梱のChromium → インストール済みのChrome → Edge の順に自動で探します。どれも無いと言われたら `npx playwright install chromium` を実行してください（Windows は Edge が標準で入っているので通常は不要）
- ポート 4780 が使用中なら 4781 以降を自動で使います。固定したいときは環境変数 `PORT` を指定

### 管理画面でできること

| 画面 | 内容 |
|---|---|
| ホーム | すべての設定の最新結果（NGがある設定・要確認がある設定・問題なし・未実行の件数）と、設定ごとの推移・実行ボタン |
| 設定 | 対象URL、**端末（PC / iPhone / Android）**、**Basic認証**、**ログイン状態**、クリック対象・除外のセレクタ、通信を許可するホスト（広告遮断）、待ち時間など。ページごとに複数保存できます |
| ホワイトリスト | 表で編集。CSVの取り込み（置き換え／追加）とダウンロード、実行結果から作った下書きの追加。照合をオフにすると観測のみ |
| 実行と結果 | 実行ボタン（端末を選べる）、進み具合（段階・残り時間）とログ、中止。最新の結果と前回からの増減、実行ごとの推移グラフ、履歴 |
| シナリオ | 開閉メニュー・モーダル・ホバーで出るメニュー・スクロールで読み込まれる要素を、「手順を行ってから押す」ように設定します。保存前でも「試す」で、対象になる要素の一覧と画面を確認できます（クリックはしません） |
| 実行前の確認 | ログイン状態を保存してある設定では、実行の前に「クリックする要素の一覧」と「安全のため押さない要素」を見せて確認を取ります（設定でオフにできます） |
| 実行結果 | レポートを管理画面の中で表示（ホーム・設定へ戻れる）。前回との比較、ログ。新しいタブで開いたレポートにも戻るためのバーが付きます |
| 前回と比較 | 前回の実行から、出なくなったイベント・増えた／消えたパラメータ・結果が変わった要素 |
| Excel 書き出し | 実行結果を .xlsx でダウンロード（概要・要素一覧・パラメータ明細・問題一覧の4シート、見出し固定・フィルター・判定の色分けつき）。クリック箇所のキャプチャを貼り込んだ版も選べます。Google スプレッドシートで使うときは、Google ドライブにアップロードして開いてください |

### シナリオ（メニュー・モーダル・スクロールで出る要素）

ページを開いただけでは見えない要素は、シナリオで「どんな手順で出すか」を決めると対象にできます。

- **手順の種類**: クリック / マウスを乗せる / 文字を入力 / キーを押す / スクロール / 待つ / 表示されるまで待つ
- **対象になる要素**: 手順のあとに**新しく押せるようになった要素**（初期表示にあるものは重ねません）。モーダルなど特定の範囲だけを見たいときは「範囲」（例: `.modal`）を指定すると、その中の要素をすべて対象にします
- 手順のクリックでは、GA4のイベントを記録しません。**手順の途中でも、GET以外の通信（POST等）は遮断します**（`network.allowUnsafeRequests` をオンにしたときだけ通します）
- 手順が失敗したシナリオは、レポート・Excel・ログに理由つきで残り、ほかのシナリオと初期表示は続けて監査します
- 「初期表示」の要素は、シナリオがなくても常に対象です

```yaml
scenarios:
  - name: メニューを開く
    steps:
      - { type: click, selector: "#menu-btn" }
      - { type: waitFor, selector: "#menu a" }
  - name: モーダルを開く
    scope: ".modal"                 # この中の要素をすべて対象にする（省略すると新しく出た要素だけ）
    steps:
      - { type: click, selector: "#open-modal" }
  - name: 一番下までスクロール        # 遅れて読み込まれる要素
    steps:
      - { type: scroll }
      - { type: wait, ms: 1500 }
```

### ログインが必要なページ

1. 設定画面の「ログイン」で、**ログイン中にだけ出る要素**（例: `.user-name`）を入れて保存する
2. 「ブラウザでログインして保存」を押すと画面付きのブラウザが開くので、いつもどおりログインする（2段階認証もそのまま）
3. ログイン後の画面が出たら管理画面で「保存」を押す。Cookie と localStorage が保存され、以後の実行はこの状態から始まる

- 実行のたびに「ログイン中にだけ出る要素」があるかを確かめ、無ければ「ログインが切れています」と表示して止めます（ログアウト状態の画面を気づかずに監査しないため）。「ログイン画面のURL」を入れておくと、そこへ飛ばされたときもログイン切れとみなします
- ログアウト・サインアウトらしい要素は、初期設定でクリックしません（保存したログイン状態がサーバー側で無効になるため）
- ツールはパスワードを保存しません。保存するのはログイン後の Cookie 等だけです
- 保存するのは対象URL・ログイン開始URL・「通信を許可するホスト」と同じ登録ドメイン（簡易判定。`a.example.co.jp` なら `example.co.jp`）の Cookie / localStorage だけです。SSO のログイン先（IdP）など他サイトのものは保存せず、何件省いたかを設定画面に表示します
- 同梱デモの会員ページ（`/demo-site/member.html`、ログインは `/demo-site/login.html`）で試せます

### データの保存先

設定・ホワイトリスト・実行結果は、このフォルダの `data/`（git管理外）に保存されます。**Basic認証のパスワードと、保存したログイン状態（Cookie）もここに平文で入る**ので、`data/` は共有・コミットしないでください。別の場所に置きたいときは環境変数 `GA_AUDIT_DATA` で指定できます。

**レポート（スクリーンショット・`results.json`・`index.html`）にも、ログイン中の画面・会員ID・Cookie に近い値（`cid`・`user_id`・URLに含まれるトークン等）が入ることがあります。共有・添付する前に中身を確認してください。** `data/` 内のファイルは、Mac・Linux では本人だけが読める権限（0600 / 0700）で作ります（Windows では権限の指定は効かないので、ユーザープロファイル配下に置いてください）。

管理画面のサーバーは自分のPC（127.0.0.1）からしか接続できず、他のWebサイトからの操作も受け付けません。

### ホワイトリストのCSV

| event | param | kind | values |
|---|---|---|---|
| click_cta | cta_name | required | download\|favorite |
| click_cta | section | optional | |
| outbound_click | link_url | required | /^https:\/\// |
| * | page_type | global | |

- `kind`: `required`（必須）/ `optional`（任意）/ `global`（全イベント共通。event は `*`）。日本語の「必須／任意／共通」でも可
- `values`: 許可する値を `|` 区切り、または `/正規表現/`。空なら値は問わない
- 見出しは `イベント名, パラメータ, 区分, 許可値` でも可。文字コードは UTF-8 と Shift_JIS（Excel の既定）のどちらでも読めます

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

## 本番で実行するときの安全策

ログイン状態のまま本番を自動クリックするので、次を既定で有効にしています（設定画面の「クリック対象」「本番での安全策」、audit.yml では下記）。

- **GET/HEAD 以外の通信を遮断**: クリック後の `POST` / `PUT` / `DELETE` 等（fetch・XHR・フォーム送信）は空の応答（204）に差し替え、サーバーには届けません。GA4 への送信は対象外（記録して `blockSend` に従う）。退会・削除・購入などが実行されるのを防ぎます。どうしても通したいときだけ `network.allowUnsafeRequests: true`。遮断した件数・URLは `results.json` の各実行に `blockedCount` / `blockedRequests` として残ります
- **危険そうな要素を押さない**: 退会・解約・削除・購入・注文・確定・申し込み、`delete` / `remove` / `purchase` / `checkout` / `unsubscribe` などの語を含む要素（表示文字・href・aria-label・id・class）はクリックしません。切るときは `excludeDangerous: false`
- ログアウトらしい要素も押しません（`excludeLogout`）

```yaml
excludeDangerous: true          # 既定。false で退会・削除・購入らしい要素も押す
network:
  allowUnsafeRequests: false    # 既定。true で記録中の POST 等も通す
```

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

## コマンドラインで使う（CI向け）

管理画面を使わず、YAMLの設定ファイルで実行することもできます。

```bash
npm run audit -- path/to/audit.yml          # --headed でブラウザ表示 / --only 3,5 で対象を絞る
npm run demo                                 # 同梱デモサイトで実行 → demo/report/index.html
npm test                                     # 動作確認（デモの判定・Basic認証・CSV）
```

レポートは `output` に `index.html`（画像埋め込みの単体HTML）、`results.json`、`results.xlsx`（Excel、画像なし）で出ます。NGが1件でもあると終了コード1になります。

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
browser: auto                            # auto / chromium / chrome / msedge
device: pc                               # pc / iphone / android（UA・画面サイズ・タッチ）。--device で上書き可
userAgent: ""                            # UAを直接指定したいとき（アプリ内Webview等）

auth:                                    # Basic認証（パスワードは環境変数で渡す）
  basic:
    username: ${GA_AUDIT_USER}
    password: ${GA_AUDIT_PASS}
    origin: https://stg.example.com      # 省略時は url のオリジンにだけ送る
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

- 対象は1つのURLだけです。ページをまたぐ操作（購入フローの途中など）は、シナリオの手順では扱えません
- シナリオの手順は、画面ごとに最初からやり直して再現します（手順が長いほど時間がかかります）
- 要素ごとにページを読み込み直すので、ページ数×要素数×実行回数に比例して時間がかかる
- `items`（eコマースの `pr1` 等）の検査は未対応
- iPhone / Android は Chromium のエンジンで UA・画面サイズ・タッチを真似ています。Safari 固有の挙動（ITP による Cookie 制限など）までは再現しません
- `stubNavigation` の空ページは実際の遷移先より速く読み込まれるので、遷移で欠損の判定は実際より厳しめ（通信が速い利用者で起きうる欠損）
- 自分が管理するサイトにのみ使ってください。広告を載せたページでは `network.allowHosts` で広告を読み込まないようにしてください（自動操作での広告表示・クリックは不正トラフィックになります）
