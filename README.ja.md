# dsh-web-search

Kagi Search と、RustXNG から Kagi へ落ちるフォールバックチェーンを、
DeepSeek Harness の web seam（`ctx.web`）の検索プロバイダとして登録するプラグインです。

MCP サーバーを経由せず、内蔵の `web_search` ツールからそのまま引けるようにします。

## 何を登録するか

| プロバイダ id | 中身 | 課金 |
| :--- | :--- | :--- |
| `kagi` | Kagi Search API v1 のみ | 1 検索 $0.012（$12 / 1,000 検索） |
| `chain` | RustXNG → Kagi の順に試す | Kagi に落ちたときだけ課金 |

どちらも同じパッケージが登録するので、`web.searchProvider` の値を変えるだけで切り替わります。
両方同時にインストールすると provider id が衝突するため、1 パッケージ・2 プロバイダの形にしています。

## インストール

```sh
dsh plugin --profile web add /home/m/Documents/repos/dsh-web-search
```

`dsh.bundle.patch` を宣言しているので、`dsh.profile.bundles` への追加まで自動で行われます。

続いて、どちらを使うかをプロファイルの patch 層で選びます。
bundle 層より後に適用されるので、ここに書いた値が勝ちます。

```yaml
- id: web
  config:
    searchProvider: chain
    fetchProvider: http
```

`patch` は対象行の `config` 全体を置き換えるため、`fetchProvider: http` の再掲が必須です
（忘れると `web_fetch` が `"multiple usable web providers"` で失敗します）。

RustXNG 側の `autoSelect` は `false` にしてください。
`dsh-rustxng` の `webSearch.autoSelect` が `true` のままだと、起動のたびに
`web.searchProvider` を `rustxng` へ書き戻し、chain の選択を奪います。

```yaml
- id: dsh-rustxng
  config:
    # ...
    webSearch:
      enabled: true
      autoSelect: false
```

## API キー

Kagi のキーは `https://kagi.com/api/keys` で発行します。
設定にはキーそのものを書かず、資格情報の参照名だけを書きます。

```yaml
# ~/.dsh/.credentials.yaml
version: 1
refs:
  KAGI_SEARCH_API_KEY: <your-key>
```

環境変数 `KAGI_SEARCH_API_KEY` でも動きます
（資格情報サービスが未マウントのときのフォールバック）。
キーは毎回の検索で解決し直すので、差し替えても再起動は要りません。

MCP の OAuth トークンは使えません。`mcp.kagi.com` の grant は MCP 専用で、
API キーとは別物です。

## チェーンの動き

既定は `order: rustxng,kagi` です。

1. RustXNG を叩く（無料）。
2. 例外が出た、または結果が `minResults` 件未満なら次のバックエンドへ。
3. Kagi に落ちた場合だけ課金される。

`minResults` の既定は `1` です。つまり 0 件のときだけ次に落ちます。
`3` にすると「3 件未満なら Kagi も試す」になり、その分だけ課金が増えます。
`promoteOnError` / `promoteOnEmpty` を `false` にすると、その条件では落ちません。

全体の締め切りは `totalTimeoutMs`（既定 30 秒）で、チェーン全体で共有します。
最初のバックエンドが遅いせいでフォールバックの時間が無くなる、という事態を防ぐためです。

全バックエンドが失敗した場合は、どのバックエンドが何で落ちたかを並べたエラーを返します。

```
Every search backend failed.
- rustxng: RustXNG could not be reached: fetch failed (ECONNREFUSED)
- kagi: Kagi answered HTTP 401 (general.no_authorization_provided). Check the KAGI_SEARCH_API_KEY credential.
```

成功したときは、どのバックエンドが答えたかを `meta` で返します。
`answeredBy` がバックエンド名、フォールバックしたときは `fellBack: true` と `skipped`（落ちた理由）が付きます。

```js
{ sources: [...], truncated: false,
  meta: { answeredBy: 'kagi', fellBack: true,
          skipped: ['rustxng: RustXNG could not be reached: fetch failed'] } }
```

`meta` は web seam の契約外ですが、seam は受け取った結果をそのまま返す
（`capSources` がオブジェクトを展開する）ので、モデルには影響せず診断に使えます。
## 設定できること

すべて `.volatile()` なので、再起動なしで設定ページから変更できます。
反映は次の検索からです。

| キー | 既定 | 意味 |
| :--- | :--- | :--- |
| `enabled` | `true` | false で両プロバイダを登録解除 |
| `debug` | `false` | デバッグログ出力 |
| `kagi.apiKeyEnv` | `KAGI_SEARCH_API_KEY` | 資格情報の参照名 |
| `kagi.baseUrl` | `https://kagi.com/api/v1` | API ベース |
| `kagi.timeoutMs` | `20000` | 1 リクエストの上限 |
| `kagi.safeSearch` | `true` | `filters.safe_search` |
| `kagi.region` | `''` | `filters.region`（`jp` など） |
| `rustxng.baseUrl` | `http://100.66.232.115:29483` | 空にするとチェーンから外れる |
| `rustxng.timeoutMs` | `8000` | 1 リクエストの上限 |
| `rustxng.language` | `''` | `ja` など |
| `rustxng.timeRange` | `''` | `day` / `week` / `month` / `year` |
| `rustxng.safeSearch` | `-1` | -1 でインスタンス既定 |
| `rustxng.categories` | `[]` | RustXNG のカテゴリ |
| `chain.order` | `rustxng,kagi` | 試す順 |
| `chain.minResults` | `1` | 成功とみなす最低件数 |
| `chain.promoteOnError` | `true` | 例外で次へ落ちる |
| `chain.promoteOnEmpty` | `true` | 件数不足で次へ落ちる |
| `chain.totalTimeoutMs` | `30000` | チェーン全体の締め切り |

## 設計上の判断

`available()` は「選択されているとき」だけ true を返します。
web seam は、`web.searchProvider` が未設定で複数のプロバイダが利用可能だと、
すべての検索を `WEB_PROVIDER_AMBIGUOUS` で失敗させます。
DSH 標準の DeepSeek プロバイダは常時マウントされているので、
無条件に `available()` を true にするプラグインは、
インストールしただけで（選択しない限り）検索を壊します。

設定行が読めないホストでは「選択されている」とみなします。
設定サービスは volatile フィールドを持つ行しか公開しないため、
行が見えないことを「未選択」と解釈すると、プラグインが黙って無効化されます。

`web.searchProvider` は自分で書き換えません。
プロバイダの選択はデプロイの設定であってプラグインの状態ではありません。
勝手に奪うと、設定ページでのユーザーの選択と衝突します。
実際、プラグインのロード中は DSH が設定書き込みを拒否する
（`HMR transactions cannot be nested`）ため、行儀の悪い実装は
選択だけ書き換えてプロバイダが存在しない状態を作り得ます。

プラグイン本体には一切パッチを当てていません。
`ctx.web.registerSearchProvider()` と通常の設定フィールドだけを使います。

## テスト

```sh
node --test 'tests/**/*.test.js'
```

21 件。Kagi / RustXNG の正規化、URL の重複排除、エラー封筒の両形式対応、
チェーンのフォールバックと、`available()` が選択状態に従うかどうかを検証します。

## ライセンス

MIT。RustXNG クライアントの正規化ロジックは
[`dsh-rustxng`](https://github.com/kgmkm/dsh-rustxng)（MIT）の実装に合わせています。
