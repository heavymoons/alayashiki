# 開発

alayashiki 自体を開発するための手順です。英語版は [DEVELOPMENT.md](DEVELOPMENT.md)。
alayashiki を**使う**側の手順は [SETUP.ja.md](SETUP.ja.md) にあります。

> これらの手順は、まだ実 AWS アカウントで通しで実行していません。壊れた箇所は報告してください。

## 必要なもの

- Node 22 以上と pnpm
- CLI から使える AWS 認証情報（`aws sts get-caller-identity` が応答すること）。sandbox は、その認証情報が
  解決するアカウントとリージョンへデプロイされます
- `jq`（以下のコマンドで使用）

## 依存関係の解決方針

同じスタックを本番で動かしている ampless に倣っています。

- **esbuild を直接の devDependency に置く。** Amplify は各関数のバンドルを `pnpm exec -- esbuild` の
  呼び出しで行いますが、pnpm の隔離された `node_modules` は推移的依存の bin をリンクしません。
  無いとデプロイが `Command "esbuild" not found` → `FailedToBundleAsset` で失敗します
- **`pnpm.onlyBuiltDependencies` で esbuild の build script を許可する。** プラットフォーム
  バイナリを配置するのがこの build script です。pnpm は既定でブロックするので省略できません。
  許可リスト形式なので、他のパッケージの postinstall が勝手に走ることもありません
- **`pnpm.overrides` で esbuild を `^0.28.1` に固定する。** 推移的依存が要求する範囲より上へ
  引き上げます。それ未満は GHSA-gv7w-rqvm-qjhr と GHSA-g7r4-m6w7-qqqr を抱えます
- **`.npmrc` に `auto-install-peers=true`** を置き、peer 範囲を警告ではなく解決させます

AWS SDK のバージョンは通常のアプリより重要です。Amplify のバンドラは `@aws-sdk/*` を Lambda の
成果物へインライン化し、ランタイム同梱版に依存しないため、宣言したバージョンがそのまま動きます。
関数は `runtime: 22` を明示しています。

## 開発ループ

```sh
pnpm install
pnpm test     # ユニットテスト
pnpm lint     # eslint と tsc --noEmit
pnpm build    # next build。Amplify Hosting が配信する、サーバーで描画する Web UI
```

`pnpm test` と `pnpm lint` は AWS を必要としません。純粋な部分（index キーの形、正規化、inline 保存の
境界）と、backend 定義の型を検証します。

`pnpm build` は `next build` で、作るのは `.next` にあるサーバー用のビルドです。静的なファイルの集まりでは
なく、[amplify.yml](amplify.yml) がそれを Amplify Hosting に渡して動かします。`pnpm build` と `pnpm lint` は
`amplify_outputs.json` を読みます。sandbox が書き出しますが、無いときは [CI](#ci) と同じように
[.github/ci/outputs.json](.github/ci/outputs.json) をその場所にコピーします。Web UI のサーバー側がしてよい
ことは [下の「構成と、アクセスが決まる場所」](#構成とアクセスが決まる場所) にあります。呼び出した人自身のトークンで、誰が尋ねているかを読むことだけです。

## データベースを必要とするテスト

大半のテストは何も必要としません。`*.integration.test.ts` は、実際のハンドラの
モジュールを DynamoDB Local に対して動かします。ここで確かめているのは**条件が
実際に何をするか**（古いリビジョンへの書き込みを本当に拒否するか、childCount が
非空ディレクトリを守るか）で、モックはまさにそこを自由に間違えられるためです。

```sh
pnpm ddb:start          # docker、インメモリ、共有データベース
pnpm test:integration
pnpm ddb:stop
```

**`-sharedDb` は省略できません。** DynamoDB Local は既定でアクセスキーとリージョン
ごとに別のデータベースを持つため、これが無いとテストが作ったテーブルはハンドラから
見えず、すべての呼び出しが「Cannot do operations on a non-existent table」で失敗します。

テーブル定義は [amplify/testing/tables.ts](amplify/testing/tables.ts) にあり、データ
スキーマのキー構成と index を書き写したものです。二重管理であり、リスクは実在します。
片方で index を動かしてもう片方を忘れると、本番に無い形に対してテストが通ります。

`pnpm test` はこれらを除外するので、Docker の無い環境でも他は全部動きます。

**1つのテストにかけてよい時間。** `pnpm test:integration` は
[vitest.integration.config.ts](vitest.integration.config.ts) の下で動き、テストに
60秒、hook に120秒を与えます（vitest 自身の既定は5秒と10秒）。これらのテストは
ソケット越しにデータベースと話し、しかもその1インスタンスを、その時点で動いている
全ファイルが共有しています。5秒は純粋関数のための予算です。その下では、暇な
マシンでは通り、負荷の高いマシンでは落ちていました。どちらのときもコードに問題は
ありません。hook がさらに長いのは、各ファイルの `beforeAll` が最初のテストの前に
全テーブルを1つずつ作るからです。**60秒より長く要るテストだけが、自分でそう
書きます**（一部のテストに添えてある `120_000` 以上がそれです）。そうでない
テストは timeout を持ちません。唯一の例外は向きが逆です。
[lately.integration.test.ts](amplify/functions/objects/lately.integration.test.ts)
の `30_000` 3つは既定より長いのではなく短い指定です。objects Lambda が1回の呼び出し
全体に持つ30秒であり、それがこれらのテストの主題なので、既定に吸収せずその数の
まま残しています。

**worker は最大4つです。** vitest の既定は `availableParallelism - 1` で、
その数がこれらのテストに何をするかは測ってあります。自前の timeout を持たない
テストのうち最も遅いものが、**4 workers で 713 ms、9 で 2065 ms**（10コアの
マシンでの既定）、**16 で 5081 ms** でした。最後は旧来の5秒の予算を超えており、
まさにこれがかつての失敗の形です。全 worker が同じデータベースを待つので、
worker を足すたびに伸びます。そこで設定で `min(4, availableParallelism - 1)` に
抑えています（#194）。10コアのマシンでの全体実行では、9では4回中3回でテストが
1分を、2回で hook が2分を使い切りました。4では6回のうち、hook が使い切ったことは
なく、テストが使い切ったのは1回でした。GitHub の `ubuntu-latest` は 4 vCPU なので、
CI は今までどおり 3 workers で動きます。**上げる方向が危険です。** worker を増やしてもデータベースが
速く答えるようにはならず、1つ1つの要求が長く待つようになるだけです。

**テーブルを作っている間は全員が止まり、上限を設けてもそれは変わりません。**
DynamoDB Local はテーブルを作っている間、他のどのテーブルへの要求にも遅く答え
ます。他に何も動いていないインスタンスで測ると、1ファイルの `createTables` に
かかる 3.8 s の間、`GetItem` が1ミリ秒未満から中央値 105 ms、最悪 754 ms に
なりました。`DeleteTable` では何も起きず、既にあるテーブルの数も影響しません
でした。全体実行では表の一式がおよそ100回作られるので、ほとんどの時間どこかの
ファイルがテーブルを作っています。そのため期限のテストは、遅い段階を、答えに
許す時間よりずっと長く止めます（15秒に対して10秒）。そうすれば、証明している
のは「期限が決めた」ことになり、呼び出しの残りが待つ余裕も残ります。それ以外の、
自前の壁時計の上限を持つテストは、全体実行ではそれを超えることがあります。見えた
ものは #194 に挙げています。どの実行もテーブルを新しく作り、既にあるテーブルの
数は作る費用を変えないので、手元の実行は CI と同じだけ冷えています。待ちによる
失敗か不具合かは、もう一度流せば分かります。単独で落ちるなら不具合です。

## CI

[.github/workflows/check.yml](.github/workflows/check.yml) は `main` への push と
すべての pull request で、5つの job として動きます。

- `unit` — `pnpm test`
- `lint` — `pnpm lint`
- `build` — `pnpm build`
- `audit` — `pnpm audit:critical`、および結果にかかわらず件数の出力。スクリプト名が
  `audit` ではなく `audit:critical` なのは、`pnpm audit` が組み込みコマンドで、同名の
  スクリプトを隠してしまうためです
- `integration` — `pnpm ddb:start`、DynamoDB Local が応答するまでの待機、
  `pnpm test:integration`、そして何があっても `pnpm ddb:stop`

**これらの名前が required check です。** branch protection は名前で参照するので、
job の名前を変えると、何も失敗しないまま merge が待つ対象から外れます。どの job も
Node のバージョンを [.nvmrc](.nvmrc) から取り、`--frozen-lockfile` でインストールします。

`integration` には、省けそうに見えて省けないものが2つあります。**データベースは
`services:` コンテナではなく step で起動します。** イメージは自分では `-sharedDb` を
付けず、`services:` からコンテナへ引数を渡す方法は GitHub のドキュメントに書かれて
いません。全テストが依存するフラグを、それに賭けることはしません。**そして
テストの前に、データベースが応答するまで待ちます。** 誰も待ち受けていないとき、
このテスト群は失敗せず skip します。1秒早く始まった実行は統合テストを全件 skip と
報告し、何も確かめないまま緑になります。待機は60秒で諦めます。

`lint` と `build` は最初に [.github/ci/outputs.json](.github/ci/outputs.json) を
`amplify_outputs.json` にコピーします。アプリがこのファイルを import しているのに、
checkout には存在しないからです。値はプレースホルダです。コードが名前で読んでいる
プロパティだけを持たせてあるので、変更が別のプロパティを読み始めると `lint` が
`Property '…' does not exist` で落ちます。そのプロパティをそこへ足してください。

## `pnpm audit` が言うことと、それにどう対応するか

このリポジトリの `pnpm audit` は一定数の警告を常に報告しますが、その数は「侵入経路の数」
ではありません。ほぼすべてが `@aws-amplify/backend-cli` の依存グラフ — コード生成器、
スキーマ取り込み、CDK ツールキット — の中にあり、それらは開発機か Amplify のビルドで動く
だけで、デプロイされた Lambda やブラウザが読むものの中では動きません。

**ゲートは `critical` で、そこはゼロに保ちます。** high と moderate で落とす job は、
足した日から赤のままになります（修正版が公開されていないものがあるため）。常に赤い check は
誰も読みません。なので CI の `pnpm audit` は critical で落ち、残りは出力するだけです。
新しい critical が出たら、それは何かが起きたということです。

### 保留しているものと、その理由

下のすべては `@aws-amplify/backend-cli` か `@aws-amplify/backend`（`ampx` とその
コード生成）経由でしか到達せず、入力はこのリポジトリが書いたもの — 自前の GraphQL
スキーマ、自前の設定 — だけです。メンバーや訪問者が渡せるものを解析する経路はありません。

| package | 入っている版 | advisory が要求する版 | 保留の理由 |
| --- | --- | --- | --- |
| `braces` | 3.0.3 | — | **修正版が存在しない。** 3.0.3 が最新で、advisory はそれを含む。CDK ツールキット配下の `micromatch` → `fast-glob` 経由 |
| `immutable` | 3.7.6 | 3.8.4 | Amplify の model generator 内、`@ardatan/relay-compiler` の transitive 依存へのマイナー更新。デプロイなしでは検証できず、生成器が読むのは自前のスキーマ |
| `lodash` | 4.17.23 | 4.18.0 | 同じ経路、`@graphql-codegen/plugin-helpers` 経由。4.18 は 4.17 が数年続いた後の最初のマイナーで、advisory は `_.template` が悪意ある文字列をコンパイルする話 |
| `mysql2` | 3.9.9 | 3.22.0 | データソースが MySQL/Postgres のプロジェクト向けの Amplify SQL スキーマ取り込み。このプロジェクトにそれは無く、コードが動かない。advisory は MySQL サーバーがクライアントに何をできるかの話 |
| `csv-parse` | 5.6.0 | 7.0.2 | 同じ取り込み系。修正版はメジャー2つ先 |
| `@graphql-tools/utils` | 1つが 12.0.0 | 12.0.1 | 4つのメジャー系列に6コピー入っており、脆弱なものは `appsync-modelgen-plugin` 経由 |

どの行も判断は同じです。デプロイのツールチェーンへの版上げは、**ここでは何もテストしない**
変更（CI は `ampx` を実行せず、どのテストも実行しない）であり、相手は到達しない advisory
です。取ることは、存在しないリスクのために検証できないデプロイを賭けることになります。

`handlebars` だけは例外で、[package.json](package.json) の override で固定しています。
修正が同じマイナー内のパッチで、critical 2件がこれで消えたためです。

### 次に見直すとき

`pnpm audit` を実行して上の表と比べます。表に**無い**ものが新しいもので、新しいものへの
最初の問いは「2つの世界のどちらにあるか」です — デプロイされた関数とブラウザの bundle か、
`ampx` とテストランナーか。`pnpm why <package>` が答え、その答えが、緊急なのか表に
加えるものなのかを決めます。

## sandbox

```sh
pnpm sandbox
```

`ampx sandbox` は個人用のスタックをアカウントへデプロイし、以後は変更を監視して再デプロイします。
`amplify_outputs.json` を書き出しますが、これはデプロイ出力なので commit しません。リポジトリではなく
デプロイに属するものです。

そのアカウント・リージョンで最初の sandbox は CDK の bootstrap も行うため、その1回だけ数分余計に
かかります。

削除:

```sh
pnpm sandbox:delete
```

スタックと、その中のすべて（workspace のデータを含む）を削除します。

## デプロイせずに CloudFormation を見る

デプロイ時にしか読まれないインフラ — lifecycle ルール、ログ保持期間、アラーム — は、アカウントを
使わずに確認できます。テンプレートをローカルで synth して中身を見ます。

```sh
CDK_OUTDIR=/tmp/synth \
CDK_CONTEXT_JSON='{"amplify-backend-namespace":"alayashiki","amplify-backend-name":"main","amplify-backend-type":"branch"}' \
npx tsx amplify/backend.ts
```

`CDK_OUTDIR` が設定されていると CDK は終了時に synth し、テンプレートがそのディレクトリに出ます。

**何を見ているかを決めるのは `amplify-backend-type` で、意味があるのは `branch` です。** `sandbox`
の synth は実デプロイには無い removal policy や auto-delete ハンドラを描くので、「スタック削除後に
何が残るか」を sandbox のテンプレートで確認すると、違うテンプレートを確認したことになります。

これは render であってデプロイではありません。CloudFormation に何を要求するかは分かりますが、
アカウントがそれを許すかは分かりません。

## sandbox スタックが詰まったとき

**初回の**作成に失敗したスタックは `CREATE_FAILED` のまま残り、更新できません。次の実行は
`NoStack: CloudFormationStack object does not hold a stack` を返します。CDK のバグに見えますが
違います。削除してからやり直してください。

```sh
pnpm sandbox:delete
```

失敗の理由は CLI の出力ではなく CloudFormation にあります。親スタックが失敗した nested stack を
指し、その nested stack のイベントに実際のメッセージが載っています。

```sh
aws cloudformation describe-stack-events --stack-name <nested-stack-arn> \
  --query 'StackEvents[?ResourceStatus==`CREATE_FAILED`].{Logical:LogicalResourceId,Reason:ResourceStatusReason}'
```

## パスキーと、束縛されるドメイン

User Pool は `webAuthnRelyingPartyId` を持ちます。これは**アプリが配信されるドメインと一致している
必要があります**。あるドメインで登録したパスキーは、別のドメインでは提示されません。値は
`ALAYASHIKI_WEBAUTHN_RP_ID` から取り、既定は `localhost`（`pnpm dev` の sandbox 用）。実デプロイでは
自分のドメインを、tracked な値ではなくデプロイ時引数として渡します。

変更前に知っておくべき点が3つあります。

- パスキーには **Essentials tier** が必要で、Lite より料金が上がります
- この設定を返すのは `aws cognito-idp get-user-pool-mfa-config` で、**`describe-user-pool` ではありません**。
  後者は設定の有無にかかわらず null を返します
- 既存 User Pool への**更新としては受け付けられません**。CloudFormation が
  `User pool attributes cannot be changed after a user pool has been created` で失敗し、sandbox の
  作り直しが必要になります。新規デプロイでは起きません。**これは本番のデプロイでも同じ**で、そこでの
  pool 作り直しは**全アカウントの喪失**を意味します。`SETUP` が relying party を最初のデプロイより前に
  決めさせているのはそのためです
- 変更すると **stack と pool が食い違った状態で残ります**。既存の sandbox に新しい relying party を
  デプロイしたところ、上記のとおり失敗した**にもかかわらず pool の WebAuthn 設定は変わっていました** —
  `get-user-pool-mfa-config` は新しい値を返し、CloudFormation は失敗を報告していました。**何が有効かを
  知る必要があるときは、template ではなく pool を読んでください**

## bootstrap を実際に動かす

予約（claim）と承認ゲートはユニットテストが届かない部分です。sandbox を立ち上げ、アプリをそこへ
向けて、ブラウザから登録してください。

```sh
pnpm sandbox   # amplify_outputs.json を書き出す。アプリはビルド時にこれを読む
pnpm dev
```

最初の登録はそのままサインインでき、`admin` として返るはずです。2つ目のアドレスは「承認待ち」と
表示され、サインインできないままになります。その承認は、管理画面ができるまで
[SETUP.ja.md](SETUP.ja.md) の CLI コマンドで行います。

**予約は1デプロイに1回だけです。** 完了した bootstrap は claim 条件のどちらの枝にも一致しないため、
最初の登録に何があっても2番目が admin になることはありません。やり直すには sandbox を削除して
デプロイし直します。

トリガーの挙動は CloudWatch Logs に出ます（`bootstrap.claim.reserved` / `bootstrap.claim.declined` /
`bootstrap.completed` / `membership.created` を JSON 1行で記録）。

## Cognito トリガーが DynamoDB を触らない理由

そのままだと次の3本の参照が閉路になり、CloudFormation が
`CloudformationStackCircularDependencyError` で拒否します。

1. **data → auth**: AppSync が User Pool を認可に使うので、data スタックが auth スタックを参照する。
   これは外せません。`defaultAuthorizationMode: 'userPool'` とはそういう意味です
2. **auth → トリガー**: User Pool が呼び出す Lambda を参照する
3. **トリガー → data**: `grantReadWriteData` や `addEnvironment` で渡すテーブル名は、data スタックの
   リソースへの参照です

外せるのは3本目だけで、**関数を別スタックへ移しても消えません**。auth トリガーを data スタックへ
置けば、閉路が `auth ↔ data` の直結になるだけです。

そこでトリガーは data への参照を一切持ちません。カスタムミューテーション（`claimBootstrap` /
`completeBootstrap` / `createApprovedMember`）を呼び、エンドポイントは**実行時に SSM 経由**で
受け取ります。これが CloudFormation 参照ではないからこそ、Amplify はこの仕組みを持っています。
`getAmplifyDataClientConfig(process.env)` がそれを読み、data クライアントは関数自身の IAM ロールで
署名します。付与はスキーマレベルです（`allow.resource(...)` はカスタムオペレーションに書けません）。
3つのミューテーションは自前のルールを持たないので、呼べるのはこの2つの関数だけです。

ミューテーションの背後で実際の `TransactWriteItems` を行うのが
[amplify/functions/bootstrap/](amplify/functions/bootstrap/) です。テーブルと同じ data スタックに
あるため、権限付与もテーブル名も同一スタック内の参照で済みます。今後テーブルを書く関数はここへ、
User Pool が呼ぶ関数は data 参照を持たない形で auth スタックへ置いてください。

これは設計そのものとも一致します。書き込みは data API を通り、トリガーは MCP ハンドラと同じく
その API のクライアントである、という形です。

## 構成と、アクセスが決まる場所

```text
amplify/
  auth/          Cognito と、bootstrap を予約・確定する2つのトリガー
  data/          スキーマ: 14 model とその index。生成operationは持たない
  shared/        index キーの生成関数とデプロイ定数。全 Lambda が共有する
src/app/         Web UI。Amplify Hosting がサーバーで描画する Next.js アプリ
src/middleware.ts  セッションの無いリクエストをサインインの画面へ送る
```

**Web サーバーは「誰が尋ねているか」を読み、「何をしてよいか」は data API が決めます。** Web UI がサーバーで
することは2つで、どちらも呼び出した人自身の Cognito トークン（cookie にあるもの）で行います。middleware
はセッションがあることを確かめ、ルートの layout は data API に呼び出した人が誰かを尋ねます（`getViewer`。
その人の member 行、role、言語）。サーバーは自分の credentials を持たず、ほかのデータを取りに行かず、
アクセスの判断もしません。ブラウザは Cognito トークンを、ページから読める cookie（`httpOnly` ではない）
に持ちます。AWS credentials は持ちません。

**ある操作をしてよいかは、1か所で決まります。data API の resolver です。** Web UI からでもエージェント
からでも、データの操作はすべて同じ AppSync API に届きます。resolver は呼び出した人の `Member` 行を読み、
active であることと、その操作をしてよいことを確かめます。2つの呼び出し側は、届き方が違います。

- **Web UI** は、ブラウザから、その人の Cognito トークンで AppSync を直接呼びます。
- **MCP エンドポイント**（`amplify/functions/mcp`、Lambda Function URL）は、まず入口で、DynamoDB を見て
  呼び出し側を確かめます。API キーのハッシュが、失効しておらず期限も切れていないキーを指すこと、
  そのキーの member が active であることです。満たさない要求はそこで拒み、ほかのどこにも届きません。
  `ping` や `tools/list` のようなプロトコルそのもののメッセージは、その入口で AppSync を使わずに答えます。
  ツールの呼び出しは、関数自身の IAM role で署名して AppSync へ進み、キーの持ち主の member を
  `actorId` で名指しします。

誰の要求かは、resolver が AppSync から渡される identity で決めます（`amplify/shared/decisions.ts` の
`attributedActor`）。Cognito の呼び出し側ならトークンの subject で、`actorId` の引数は捨てます。IAM で
認証された呼び出し側には subject が無いので、`actorId` の引数をそのまま受け取ります。どの role が署名したかは、
resolver では確かめません。そもそもどの IAM principal が API に届けるかは IAM が決めます。スキーマが
許しているのは、query と mutation を許された MCP の関数と、mutation を許された2つの Cognito トリガーです。
トリガーの分は、`amplify/backend.ts` が明示的な deny で、それぞれが呼ぶフィールドだけに絞っています
（`amplify/auth/trigger-operations.ts`）。同じ AWS アカウントの中で、
この API への `appsync:GraphQL` を許された principal なら、同じような呼び出しに署名できます。
その先は、resolver が人に対するのと同じように判断します。

## MCP の面

エージェントは [amplify/functions/mcp/](amplify/functions/mcp/) から alayashiki に届き、#127 から先は
ページのツールだけが出ています。`read_page`、`write_page`、`comment_on_page`、`set_page_status`、
`set_comment_status`、`delete_page`、`page_history`、`list_pages`、`pages_linking`、`list_keywords`、
`get_updates` の11個と、#163 から加わったファイルのツール `upload_file` と `file_url`、#181 から加わった
`survey_wiki` です。`survey_wiki` は、整理を提案する材料を読むだけのツールです。読み取りには上限があり、
指標ごとに観測範囲・根拠・読み切ったかどうかを添えて返し、点数は付けません。どれも [page-resolvers.ts](amplify/functions/objects/page-resolvers.ts) の
GraphQL フィールド1つに対応し、[tools.ts](amplify/functions/mcp/tools.ts) の手書きの文書で送られ、
`MCP_DOCUMENTS` にそのフィールド名で登録されています。`seedPages` はフィールドですがツールではなく、
`initialize` が呼びます。

- **オブジェクトの resolver は外しました**（[#159](https://github.com/heavymoons/alayashiki/issues/159)）。
  `objects` 関数が答えるのはページのフィールドだけで、API からも Web の画面からも、wiki より前の
  モデルのテーブルはもう読みません。
- **`lately` が付くのは5つのフィールド**、[decisions.ts](amplify/shared/decisions.ts) の
  `PAGE_FIELDS_CARRYING_LATELY` です。作業中にエージェントがするページの書き込み4つと、`pagesLinking`。
  `tools.test.ts` が `MCP_DOCUMENTS` を歩いて、この一覧と、それを選ぶ文書とを揃えます。
- **`initialize`** は最初に `seedPages` を呼び、その答えがどうでも先へ進みます（ログは
  `mcp.seed_failed`）。次に、自己紹介、開いている issue、共有スキル、整理の提案が拠る survey の2項目（#187）、`Home` の有無を並べて読みます。
  instructions はすべての短縮形です（#216）。自己紹介、[guidance.ts](amplify/shared/guidance.ts) の各行の
  短縮形（サーバーがしていることと、それが求めること。workspace の使い方は Home のものなので含めない、#221）、
  開いている issue の数、共有スキルがあればその一覧、提案があればその提案、最後に入るだけの Home（入らない分は示す、#218）を、Claude Code が保持する 4,096 未満の
  `MAX_INITIALIZE_UNITS`（UTF-16 単位）に収めます。各行の全文と完全な自己紹介は `about_workspace`、Home は
  `read_page` で読みます。読めなかったものは、その節が1行でそう書きます。
- **メンバーが書いた文字列を1行で出すとき**——instructions の表示名とスキルのタイトル、フックのタイトルと
  snippet——は [content.ts](amplify/shared/content.ts) の `oneLine` を通します。フックは単独で
  インストールされるので、その写しを持っています（#113）。タイトル自体も1行です。`titleProblem` が
  制御文字を拒否し、live の書き込みにも import にも効きます。

`amplify/functions/mcp/pages.integration.test.ts` は、すべてのツールを JSON-RPC の要求から DynamoDB
Local まで通して戻します。AppSync の代わりに、各文書が選んだものだけを残す中継を置いています。

## ページのファイル

ページにはファイルを付けられます（#163）。スクリーンショット、ログ、PDF など、1つ 25 MiB まで。行は
`PageFile`（キーは `workspaceId` と `fileId`、ページごとの一覧は `byPage`）で、バイト列はバケットの
`files/{fileId}` に置きます。キーは id だけなので、objects 関数の権限はこの prefix ひとつです。名前・型・
大きさの規則は [shared/files.ts](amplify/shared/files.ts)、行と URL は
[functions/shared/files.ts](amplify/functions/shared/files.ts) にあります。

- **アップロードは呼び出し2回と `PUT` 1回です。** `requestFileUpload`（ツールでは `upload_file`）が
  メンバー、ページ（削除済みなら `gone:`）、import の hold（`importing:`）、名前・型・大きさ（`invalid:`）を
  確かめ、`pending` の行を書き、15分有効の presigned `PUT` と、付けるべきヘッダーを返します。
  `Content-Type`、`Content-Length`、`If-None-Match: *` を署名に含めるので、別のバイト列、別の大きさ、
  2回目の上書きは S3 自身が拒みます。次の `fileUrl`（`file_url`）がオブジェクトを見ます。無ければ
  `notFound:`、大きさが違えば `invalid:` で行は pending のまま、宣言どおりなら `ready` に進め、5分有効の
  presigned `GET` を、保存した名前の attachment として返します。
- **URL は保存せず、ログにも出しません。** 行にもログ行にも残しません。ログにはファイルの id と大きさだけを
  出します。URL はどれも、メンバーを確かめた後に、その要求のために作ります。
- **無いキーは 404 ではなく 403 で返ります。** objects 関数が持つのは `files/*` への `s3:PutObject` と
  `s3:GetObject` だけで、バケットへの権限は無いので、`HeadObject` は「無い」と「許されていない」を区別
  できません。どちらも「まだアップロードされていない」として扱い、状態コードをログに出します
  （`file.not_uploaded`）。
- **本文からは `[表示名](alayashiki-file:<fileId>)` でファイルを参照します。** 画面では押したときに URL を
  取りに行くボタンになり、索引には何も入りません。`/page` はページのファイルを一覧し、ブラウザから
  バケットへ直接アップロードします（`connect-src` はすでに `https://*.amazonaws.com` を許しています）。
- **ファイルを消す手段はまだありません。** `files/` に効くライフサイクルの規則も無いので、バイト列は誰かが
  手で消すまで残ります。ページを削除しても、そのファイルの行とバイト列は残り、`fileUrl` は `gone:` で断ります。
- **archive はファイルを運びます**（#165）。中身ごと運ぶので、import したページの
  `[表示名](alayashiki-file:…)` は、その先でも同じファイルを指します。中身がアップロードされなかった
  `pending` のファイルは運びません——運ぶものが無いからです——`files-not-carried.json` に名前を残します。
  中身が無くなった `ready` のファイルは、無いまま終えるよう言われない限り export を止めます。
  [workspace を持ち出して持ち帰る](#workspace-を持ち出して持ち帰る) を見てください。

`amplify/functions/objects/files.integration.test.ts` が DynamoDB Local と偽のバケットで一巡を通し、
`amplify/functions/shared/files.test.ts` が署名した URL をオフラインで読みます。

## スキーマ変更の代償

pull して install すれば、起動中の sandbox が再デプロイします。

```sh
git pull
pnpm install
```

**スキーマ変更の一部はテーブルを作り直し、データも消えます。** DynamoDB はキースキーマをその場で
変更できないため、model の `.identifier([...])` 変更・model のリネーム・キーフィールドの型変更は、
テーブルの削除と再作成になります。secondary index の追加・削除はその場で適用されますが、一度に
処理できる index 変更は1つで、大きな backfill には時間がかかります。第一slice の実装中は sandbox の
データを使い捨てと考え、キーの形を変えたら作り直してください。

**model を外すと、そのテーブルが行ごと消えます。** sandbox でもブランチでも同じです。model のテーブルは
`Custom::AmplifyDynamoDBTable` で、削除保護が無ければ削除の設定は `DESTROY` です。wiki より前のモデルの
13 のテーブルはこうして消しました（[#159](https://github.com/heavymoons/alayashiki/issues/159)）——
データを移し終えたあとに、それだけの変更として。その変更のテンプレートの差分が、その13のテーブルだけ
であることを読めるようにするためです。

**テーブルには削除保護を付けず、バケットはアプリより長く残します。** 両者をあえて違う設定にしています。
`defineStorage` に `keepOnDelete` を渡しているので、アプリを削除してもファイルのバイト列と `exports/` の
archive は残ります。archive は、新しい deployment へ読み戻せる唯一のものです。テーブル側に削除保護を
付ければ、上のテーブル置換を「行の喪失」ではなく「デプロイの失敗」に変えられます。その価値はあります。
一方で、このリポジトリが文書化している撤去手順——コンソールでアプリを削除する——が途中で止まり、誰も
消せないスタックが残ります。さらに、ここには branch にだけ付けて sandbox には付けない確実な方法が
ありません。sandbox では `pnpm sandbox:delete` がテーブルを消せる必要があります。そのため付けていません。

**すべてのテーブルに point-in-time recovery を付けています**（[#85](https://github.com/heavymoons/alayashiki/issues/85)）。
`backend.ts` が、スキーマにあるすべてのテーブルに有効にするので、後から足したモデルも対象になります。
テーブルの管理の仕組みは、これをその場で当てます。キーも索引も変わらず、テーブルは作り直されません。
誤った書き込みや削除は、これで戻します。料金はテーブルの大きさで決まり、1人で使う量なら月に数セント
です。export の代わりにはなりません。同じアカウントの中にあり、アプリや sandbox を削除すると、テーブルと
一緒に消えるからです。

**どこまで戻せるかは、有効にした時点で決まります。** 各テーブルを戻せるのは、そのテーブルの範囲の中の
秒です。範囲は、有効にした時点（有効にしてから35日が過ぎた後は、35日前）から、数分前までです。有効に
するデプロイの直後には、それより前へは戻れません。何かを計画する前に、テーブルごとの範囲を確かめて
ください。

```sh
aws dynamodb describe-continuous-backups --table-name <そのモデルに Amplify がデプロイしたテーブル> \
  --query 'ContinuousBackupsDescription.PointInTimeRecoveryDescription.[PointInTimeRecoveryStatus,EarliestRestorableDateTime,LatestRestorableDateTime]'
```

**対象はテーブルだけです。** ページのファイルのバイト列は、バケットの `files/` の下にあり、PITR は届き
ません。その以前の版を残すのは、バケットのバージョニングです。今は、それを消すものはありません。

**戻すと、元のテーブルの横に新しいテーブルができます。** 動いているテーブルを巻き戻すわけではありません。

```sh
aws dynamodb restore-table-to-point-in-time \
  --source-table-name <そのモデルに Amplify がデプロイしたテーブル> \
  --target-table-name <新しい名前> --restore-date-time <戻したい時点>
```

**そこからの復旧は、行を1つずつ書き戻すことではなく、テーブルをまたいだ計画です。** テーブルは互いに
対応しています。

- `Page` の行は、`PageRevision` の現在の版を指し、`Comment` の件数を数えています。
- `PageName` は、タイトルからページを指します。
- `PageKeyword` と `KeywordStat` は、現在の版のリンクを索引しています。
- `Sequence` は、払い出したどの番号よりも大きい issue の採番を持っています。
- `PageFile` の行には、`files/` の下のバイト列が要ります。

行を1つだけ書き戻すと、無い版を指すページ、違うページを指すタイトル、同じ番号を二度払い出す採番が残り
かねません。そのため、次の順に進めます。

1. 戻す時点を決め、関わる**すべての**テーブルの範囲に、その時点が入っていることを確かめる。
2. それぞれのテーブルを、同じ時点の新しいテーブルとして戻す。
3. 動いているテーブルと比べ、何が変わったかを洗い出す。どのページか、どの名前か、採番の値はいくつか、
   どのファイルか（そのバイト列がバケットに残っているか）。
4. できるところはアプリを通して直す。たとえば、戻した版の本文で `write_page` する、消したページを同じ
   名前で作り直す、など。そうすれば、テーブルどうしの整合はサーバーが保ちます。直接行を書くのは、その
   ような経路が無いところだけにし、その場合は関わる行をすべて一緒に書く。
5. 使い終わったら、戻したテーブルは消す。ほかのテーブルと同じく、料金がかかります。

アプリが読むのは Amplify がデプロイしたテーブルのままで、戻したテーブルを指すものはありません。

[amplify/data/resource.ts](amplify/data/resource.ts) を触るときは、次の2つを忘れないでください。

- **全 model が全生成 operation を無効化する。** 生成ミューテーションは行を直接書き、facet・tag・履歴の
  整合を保つ transaction を迂回します。生成クエリは `Member.status` を参照できないため、ban された
  メンバーの ban 前トークンに答え続けます
- **カスタムクエリが最低1本必要。** 生成 operation を全て無効化した状態で mutation しか無いと
  `Query` ルートが存在せず、AppSync が `There is no top level schema object defined` で拒否します。
  その1本が `getViewer` で、これはどのみち必要です（認証済みの全経路が呼び出し元の `Member` 行を
  必要とするため）
- **各 index は自分のキーフィールドを持つ。** sparse index が項目を落とすのは*その index 自身の*キーが
  無いときだけなので、2つの index が1つのキーフィールドを共有すると正しく動きません

**admin でないメンバーが `Member` の行についてできることは2つで、どちらも意図したものです**
（[#157](https://github.com/heavymoons/alayashiki/issues/157)）。`setMyDisplayName`（preferences の
関数、`setMyLocale` の隣）は、呼び出し元自身の `displayName` を書きます。キーは Cognito の subject で、
有効なメンバーであることを書き込みの条件にします。前後の空白を除き、1行で、64文字以内・128バイト以内、
空なら名前を消します。`listMemberNames`（viewer の関数、`getViewer` の隣）は、有効なメンバーなら誰にでも、
全メンバーの `memberId` と `displayName` を返します。BAN されたメンバーも含めます（書いたものが履歴に
残っているため）。メールアドレス・役割・状態は `ProjectionExpression` で読みもしません。カーソルは出さず、
パーティション全体を1回で返します。封をしたカーソルには workspace の ref が要り、それは viewer に
ほかの理由の無い `Workspace` への書き込みになるからです。どちらも新しい IAM 権限は要りませんでした。
viewer は `Member` に `grantReadData`（`Query` を含む）を、preferences は `UpdateItem` を、もともと
持っています。ほかのメンバーについてのそれ以外は、admin 用の `listMembers` のままです。名前は Web の
画面のためのもので、MCP ではエージェントに今までどおり ID が届きます。

## workspace を持ち出して持ち帰る

個人用の workspace は、自分のバケットへ書き出し、ただのファイルとして持ち出し、**何も入っていない**
deployment へ読み戻せます。その両半分が `export-workspace` と `import-workspace` です。どちらにも
スケジュールを与えていません——どちらも archive がバケットにあるあいだ `Workspace` 行に
**transfer hold** を置き、hold は誰かが指させる時点で行う判断だからです。

どちらも手で起動し、どちらも **`complete: true` と答えるまで**起動します。1回の run は Lambda の15分
より短い budget で働き、尽きたら次の単位——1ページ、長いページならその一部——の手前で止まり、止まった step を添えて
`complete: false` と答えます。もう一度起動すればそこから続きます。途中で止まった run はエラーでは
ありませんし、後始末も要りません。

**どの関数を起動するか。** 物理的な関数名は Amplify が付けるので、このリポジトリにある名前は
**打ち込むもの**ではなく**探す手掛かり**です——以下の `<Amplify が … に付けた関数名>` はそれを指します。

```sh
aws lambda list-functions --query 'Functions[].FunctionName' --output text \
  | tr '\t' '\n' | grep -iE 'export|import'
```

以下の起動はすべて `--cli-binary-format raw-in-base64-out` を付けます。付けないと AWS CLI v2 は
`--payload` を base64 として読むからです。

**`--cli-read-timeout 0` も付けます。これらは同期呼び出しで、CLI は既定で60秒しか応答を待たない
からです。** どちらも13分の予算で走り、import の初回はそのうち最初の1分を待機だけに使うので、
既定のままでは関数がまだ働いている最中に CLI が諦めます。諦めるのは応答であって処理ではありません。
関数はクライアントが何をしようと自分の終わりまで走ります。とくに効くのは初回の export で、その応答が
以後の起動に必要な `exportId` を運んでいます。取り逃したときは `{"mode":"export"}` をもう一度起動
すれば、いま workspace を握っている export を名指して拒否されるので、その名前が id です。

### 書き出す

```sh
aws lambda invoke --function-name <Amplify が export-workspace に付けた関数名> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out --payload '{"mode":"export"}' /dev/stdout
```

これが hold を取り、`exportId` を発行します。id は返り値の中にあります。**2回目以降は必ずその id を
渡します。** id の無い payload は「新しい export を始める」という意味で、最初の起動がまだ握っている
hold に拒まれるからです。

```sh
aws lambda invoke --function-name <Amplify が export-workspace に付けた関数名> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"export","exportId":"<exportId>"}' /dev/stdout
```

返り値が `"complete": true` と `"phase": "exported"` になるまで繰り返します。manifest は最後に書かれ、
**その存在こそが「この archive は完全である」と言うもの**です。そのうえで持ち帰り、検証します。

```sh
aws s3 sync s3://<bucket>/exports/<exportId>/ ./backup/
pnpm export:verify ./backup
```

終了コードは、健全で欠けの無い archive なら `0`、どこかがおかしければ `1`（問題をすべて挙げます）、
ディレクトリを渡さなければ `2`、そして**健全だが欠けのある archive なら `3`** です。欠けのある archive とは、
export が一部の `ready` のファイル無しで終えるよう言われたもの（後述）で、`INCOMPLETE` とそれぞれの
ファイルを表示します。`pnpm export:verify ./backup --accept-missing` はそれを受け入れて `0` で終わります。
アップロードされなかったファイルは情報として挙げるだけで、終了コードは変えません。

**`export:verify` に AWS 認証情報は要りません。ネットワークにも出ません。**
[amplify/shared/export-format.ts](amplify/shared/export-format.ts) の `verifyArchive` を、ディスク上の
ファイルに対して走らせるだけです——**import が1行でも書く前に走らせるのと同じ関数**で、そこに意味が
あります。ここを通る複製は、import が受け取る複製です。manifest が挙げる全ファイルを読んでサイズと
SHA-256 を照合し、そのうえでファイルの意味を確かめます。各ページの版が現在の版から1本の鎖になって
いること、キーワードが現在の本文の宣言するものであること、版に取り込まれたコメントが指す版をその
ページが持っていること、コメント数が実際のコメントと合うこと、最後の status の変更がページの status と
合うこと。名前の行がページの求めるものと過不足なく一致すること。`Sequence` の行が形式の知っている
ものだけで、issue の採番がどの issue 番号より小さくないこと。`files.json` の各行が writer の作りうる
ファイルで、archive が運ぶページに付いていて、重複せず、宣言どおりの大きさで中身が manifest に載っている
こと、そして `files/` の下にどの行も指さないものが無いこと。`files-not-carried.json` の各行が、運んだ
ファイルと重ならず、中身が manifest に載っておらず、archive が運ぶページに付いていて、status に合う理由を
持っていること。manifest の count が実際に見つけたものと
合うこと。ファイルの中身もほかのものと同じく SHA-256 を照合するので、複製のファイルが欠けていないことを
言うのはこの検査です。sync でついてくる `progress.json` は export 自身の栞であり、どの manifest にも載っておらず、
どちらの側も読みません。

**archive とは何か。** 形式の版 3 はページとそのファイルを運び、wiki 以前のモデルは何も運びません
（#124、#165）。`pages/` の下にページごとに1ファイル——ページ、本文を含む版の鎖の全部、出来事と隠した
コメントを含むスレッドの全部、各キーワードにリンクし始めた時刻——そして `files.json`（`PageFile` の行、
`fileId` の順）と `files/{fileId}` の下の各ファイルの中身、`files-not-carried.json`（使える中身が見つから
なかった行と、その理由）、`names.json`（`PageName` の行）、
`sequence.json`（`Sequence` の行すべて。欠番を含む issue の採番と、種ページを作り終えたことを言う
`seeds`）、`workspace.json`、`audit.json`、人が読むための `markdown/` です。**版 2——ファイルの無い
ページだけの archive——は今も読めます。** ファイルの無い archive として扱うので、#165 より前に取った
archive は今までどおり import できます。**export が書くのは版 3 です。seed が終わっていない workspace
だけは版 4 で書きます**（#174）。
- 版 4 は、版 3 に `workspace.json` の `seedLocale`（その seed を書いている言語）を足したものです。
- #174 より前の reader はこの項目を無視するので、seed を別の言語で仕上げてしまうおそれがあります。
  そのため、その reader が拒否する版にしています。それ以外の archive は版 3 のままで、今までどおり
  import できます。
- 検証では、この2つを組で確かめます。版 4 には `seedLocale` があって `seeds` 行が無く、それより前の版には
  `seedLocale` がありません。

**版 1 の archive——
オブジェクト・タスク・ファイル——は、ページを持つ deployment には import できません。** そのモデルから
このモデルへの道は作りません。ファイルとして手元に残したいなら、上げる前に今の exporter で取って
おいてください。

**どのファイルを運ぶか。** ページの後に、`PageFile` の行を1つずつ見ます。`ready` のファイルは、
`files/{fileId}` から中身を読み、SHA-256 を計算して archive に書きます。`pending` でも、宣言どおりの
大きさの中身があれば——アップロードしたが `fileUrl` を誰も呼んでいないもの——運び、archive の中では
`ready` です。元の行は変えません。import の後は、運んだファイルはすべて `ready` で、`readyAt` は元のもの
です（元で `pending` だったものにはありません）。ページを読み終えた後に作られたページに付いたファイルは、
ページと食い違う名前と同じく export を失敗させます。export し直してください。

それ以外の行は運ばず、`files-not-carried.json` に `{ fileId, pageId, name, sizeBytes, status, reason, foundBytes? }`
として名前を残します。

- **中身の無い `pending`**（アップロードを求めて送らなかったもの）は理由 `never-uploaded`、大きさの違う
  中身があるものは `size-mismatch` です。使えるファイルだったことが一度も無いので、情報として残すだけで
  何も止めません。
- **中身が無くなった**（`missing`）**か大きさの違う**（`size-mismatch`、`foundBytes` 付き）**`ready` の
  ファイル**は、使えたファイルです。それを欠いた archive は、完全なバックアップに見えてそうではありません。
  **既定では export は終わりません。** 全行を見終えたところで
  `export failed: N file(s) marked ready have no usable bytes in the bucket` で失敗し、それぞれのファイルの
  id・名前・大きさ・ページとその題名・理由を挙げ、ファイルごとに `export.file_missing` を1行ログに出します。
  hold と export の栞は残り、manifest はありません。もう一度起動しても同じことを言います。そこからは、
  中身を戻して export を `delete` し、export し直すか、欠けを記録してこの export を終えるかです。

  ```sh
  aws lambda invoke --function-name <Amplify が export-workspace に付けた関数名> \
    --cli-read-timeout 0 \
    --cli-binary-format raw-in-base64-out \
    --payload '{"mode":"export","exportId":"<exportId>","acceptMissingFiles":true}' /dev/stdout
  ```

  `acceptMissingFiles` は export を始めるときにも渡せ、一度渡せばその export の終わりまで効きます。

manifest はそれを数えます。`counts.filesNotCarried` は `files-not-carried.json` の全行、`counts.filesMissing`
はそのうちの `ready` のもので、`acceptMissingFiles` を渡さない限り 0 です。終わった export の返り値は
それらを `filesNotCarried` として挙げ、`export:verify` は `filesMissing` が 0 より大きい archive を
**欠けがある**（終了コード `3`）と言います。

**export が読んでいるあいだも書き込みは止めませんし、止める必要もありません。** 各ページは1つの状態と
して読みます——ページの行、版・コメント・キーワードの行、そしてもう一度ページの行。ページへの書き込みは
どれも行の `writeCount` を1つ増やすので、そのあいだに書かれたページは最初から読み直します。5回続けて
書かれたページは「writes keep landing」で export を失敗させ、あとでやり直します。通り過ぎたあとに
作成・改名・削除されたページは、ページと食い違う名前として現れ、これも export を失敗させます。
どちらでも、始めた archive を健全なものとして仕上げることはありません。`delete` を起動して export し
直してください。

**何かを取る前・書く前に拒むのは1つで、purpose が `personal` であることです。** archive は
「1人が自分の workspace を持ち帰った複製」です。共有 workspace の中身は、1人のメンバーが持ち出せる
ものではありません。（以前は、wiki より前のモデルの purge が開いているあいだも拒んでいました。その
purge は外しました、#159。）

### archive をバケットから取り除く

`exported` になっても hold は残ります。外すのは専用の mode で、
同じように `complete: true` と答えるまで起動します。

```sh
aws lambda invoke --function-name <Amplify が export-workspace に付けた関数名> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out \
  --payload '{"mode":"delete","exportId":"<exportId>"}' /dev/stdout
```

**`aws s3 rm` では消えません。** このバケットは versioning が有効で——署名付き PUT は窓が開いている
あいだ再送できるので、キーだけではバイト列を特定できません——素の delete は archive のバイト列を
delete marker の下の noncurrent version として残します。誰もそこを見に行かず、ページの purge が
できたとき（#86）、それは**archive に残った1つを除いて**全部の複製を壊すことになります。`delete` は version と delete
marker の両方を列挙して version id ごとに消し、列挙が空で返ったときにだけ hold を外します。どの時点
からでも再開できます。どこまで進んだかを言うのは archive ではなく hold の phase だからです。

**archive が手元のディスクに来て検証も通ったら、バケットから消してください。** 置きっぱなしの archive は
誰も面倒を見ていない workspace の複製で、workspace を hold したままにします。

### archive を読み戻す

import は archive が運ぶ id をそのまま復元するので、**自分のものを何も持っていない** deployment にしか
入れられません。[SETUP.ja.md](SETUP.ja.md) のとおりに新しい deployment を作り、最初の1人として
sign-up し——それが owner であり唯一のメンバーである状態です——何も置かずにおきます。**import は
種ページを置く（`seedPages`）より前に行います。** 種ページを置いた deployment にはページと `seeds` の
行があるので空ではなく、import は拒まれます。元の deployment が種ページを置き終えていれば archive は
その `seeds` の行を運び、そのあとの種ページの初期化は何も作りません——元で削除・改名された種ページは
そのままです。運んでいなければ、そのあとの初期化はタイトルの欠けている種ページだけを作ります。
そのうえで:

```sh
aws s3 sync ./backup/ s3://<bucket>/imports/<importId>/
aws lambda invoke --function-name <Amplify が import-workspace に付けた関数名> \
  --cli-read-timeout 0 \
  --cli-binary-format raw-in-base64-out --payload '{"importId":"<importId>"}' /dev/stdout
```

`importId` は自分で決めます。archive を置いた prefix の名前そのもので、英数字とハイフンだけで作ります。
この id は「読む prefix」と「最後に空にする prefix」に埋め込まれるからです。`complete: true` と答える
まで起動します。そこまで来れば archive はバケットから取り除かれ、workspace の hold も外れています。

そのあとに走らせるものはありません。キーワードの集計（`KeywordStat`）は事実ではなく数なので archive
には入らず、import 自身が、書いた posting list と document のタイトルから作り直します。

**拒否は2つ、どちらも2回訊かれます。** import には **active なメンバーがちょうど1人**であることが
要ります——archive の全 actor をその1人に書き換えるので、「その1人」が要るのです——そして
**deployment が空である**ことが要ります。ページの7テーブルと `PageFile` のどれにも行が無いことです。id が archive
から来るからです。どちらも hold を
取る**前**に訊きます。拒否が何も残さないためです。そしてどちらも hold の**あと**にもう一度訊きます。
最初に訊いてから hold までのあいだに、誰かが sign-up したりページを書いたりできるからです。2回目で
拒否したときは hold を返し、**archive には手を触れません**——始められないことは、誰かのバックアップを
消す理由になりません。

それより前に、archive 自体が検証されます——`pnpm export:verify` が走らせるのと同じ `verifyArchive`
です——`formatVersion` は 2 か 3 である必要があり、版 1 は理由を添えて、それ以外は知らない版として
拒みます。どちらも hold を取る前に訊くので、どちらで拒まれても deployment には何も起きません。

**`export:verify` との違いが1つあります。ここではファイルの中身を hash しません。** 1つ 25 MiB までの
ファイルの中身をすべて hash すると、1回の呼び出しで15分を超えるおそれがあります。そこで hold の前には、
各ファイルの中身が manifest の言う大きさであることだけを確かめます。ファイルを1つずつ訊くのではなく
`imports/<importId>/files/` を一覧して（`ListObjectsV2`、1ページ分の大きさをまとめて）確かめ、**この
検査は途中から続けられます**。ページごとに栞——continuation token と、見つけたもの——を manifest の
SHA-256 と一緒に `imports/<importId>/import-preflight.json` に保存し、時間が尽きた呼び出しは
`{"complete": false, "phase": "checking", "step": "checking", "filesChecked": …, "filesToCheck": …}` と答えます。
**何も hold せず、deployment には何も書きません。** もう一度起動すれば token の続きから進みます。hold を
取るのは検査が終わってからです。無いファイルや大きさの違うファイルは、名前を挙げて——
`files/<fileId> ("<name>" on page <pageId>): listed in the manifest but not in the archive`——やはり hold の
前に拒みます。archive を直してもう一度起動すれば、検査は最初からやり直します。途中で archive を置き換えた
ときも同じです。SHA-256 の違う manifest は別の archive だからです。栞のファイルは archive の隣にあり、
cleanup がほかと一緒に消します。中身は、`Sequence` の行の後、監査記録の前の `files` の段で、書き込む直前に読み、manifest の
SHA-256 と照らします。合わなければ「not the ones the archive was made with」で import をそこで止め、
そのファイルは何も書かず、hold も持ったままです。export したときの archive を置き直して、もう一度起動して
ください。つまり完全な検査は今も2回行います。アップロードする前の `pnpm export:verify` と、書き込む
瞬間の import です。中身は SHA-256 と `If-None-Match: *` を付けて `files/{fileId}` に置き、その後に行を
`ready`、owner が書いたものとして書きます。そのキーにすでにある中身は、大きさと hash が archive のもの
と同じときだけこの import のものとみなし、それ以外は上書きせずに import を止めます。

**運ばなかったファイルを記録した archive は、そのまま import します。** それらには何も書きません——書く
中身が無いからです。hold の後の返り値にはすべて `filesNotCarried` として挙げ、import を始めたときと復元を
終えたときに、ファイルごとに `import.file_not_carried` を1行ログに出します。その中の `ready` のものは、
export したときに失うことを受け入れたファイルです。

**abort はありません。** export は `delete` で捨てられますが、import に相当するものはありません。
中途半端に復元された deployment を安全にするのは「hold を外すこと」ではないからです。途中で続けられなく
なったら、**deployment を作り直します。** 最後の step まで archive には何も起きないので、新しい
deployment へもう一度 import できます。

### import が走っているあいだ

import が workspace を握っているあいだ、**通常の書き込みも拒まれます。** ページの書き込み、issue の
採番、種ページの `seeds` の行のどれも、書く前にそれを訊きます。メッセージはその import と、
何を起動すればよいかを言います。これは用心ではなく完了条件そのものです——import 中に書かれたページは
どの archive にも無く、そのまま進めば import は archive を消し、hold を外し、「誰も export していない
ものが入った workspace を復元した」と報告することになります。

**だから import が hold を取って最初にすることは待つことです。** ページの書き込みは、import が workspace を
握っているかどうかをトランザクションの中ではなく、送る前に訊きます。**hold が存在する直前にその問いを
通過した request は、まだ途中にいます。** 着地していない書き込みは、import がどれだけ遅く確かめても
見えません。これを縛るのは writer 自身の寿命です。ページを書く関数にはどれも `WRITE_REQUEST_TIMEOUT_SECONDS` しか与えて
いないので、`IMPORT_SETTLE_MS`——その2倍で、時計のずれと、Lambda が殺された時点で既に線上にあった
request のぶんの余裕です——だけ待てば「もう走っている writer はいない」が希望ではなく事実になります。
**その後で初めて**「この deployment は空か」を訊きます。逆順にはしません。待ちは hold を取った時刻から
数えるので、budget が尽きて途中で返った起動が待ちを最初からやり直すことはありません。返り値が、いつ
戻ってくればよいかを言います。

待ったかどうかによらず、**最後の問いは deployment 自身に訊きます。** archive を消す前に、import は
「archive が運んでいないページ・名前・採番・集計・ファイルの行」と「復元したあとに書かれたページ」を探し、見つけたらそれを名指して、hold も archive も持ったまま
止まります。

### 移るもの、移らないもの

| | |
| --- | --- |
| **移る** | 削除したものを含むすべてのページと、その本文を含む版の履歴の全部／隠したものを含むすべてのコメントと出来事／各ページが各キーワードにリンクし始めた時刻／中身がバケットにあるページのファイルと、その中身（削除したページのものも）／名前の行／issue の採番と、種ページを置き終えたかどうか、その言語（`seedLocale`、#174）／監査記録／workspace が自分を何と呼んでいるか（label・purpose・扱うプロジェクト） |
| **作り直す** | すべての index キー／ページの snippet・サイズ・キーワードの cache・コメント数／posting list（`PageKeyword`、各ページの現在の版から）／キーワードの集計（`KeywordStat`）——すべて import 自身が |
| **移らない** | 中身がアップロードされなかったファイルと、無いまま終えるよう言われた export で中身が無くなっていた `ready` のファイル（どちらも `files-not-carried.json` に名前を残す）／wiki 以前のモデル（テーブルごと外しました、#159）／メンバーと、誰が属していたかの記録／API key／bootstrap／workspace の `ref`・`treeVersion`・admin 数／その他すべての運用状態 |

**archive は、DynamoDB が持つ行そのものではなく論理形です。** 2行目はまるごとそのことです。index キーは
archive に書きません。`wsUpdatedSk`・`typeStatusPk`・`keywordPk` などは、writer が使うのと同じキー生成関数から
作り直します。そうすることで、ストレージの移行を「これまでに作られたすべての archive」ではなく
**exporter が吸収**します。コメント数は複製せず、import が書いたコメントから数えます——archive が元の数を
運ぶのは、verifier がそれをコメントと突き合わせるためだけです。

**3行目は、復元された deployment を正直に保つためのものです。** 新しい deployment は自分の user pool と
1人のメンバーを持つので、archive のメンバーが収まる先はありません。`ref`・`treeVersion`・admin 数は
移る先自身のもので、触りません。ここは archive の出てきた deployment ではなく、それを名乗ってはいけない
からです。

**API key は移りません。** import のあとに発行し直してください。

**復元された workspace の既知の性質。** どれも「あとで直すバグ」ではなく、archive が正直に言えること
そのものです。

- **actor は全員 owner になります。** ページを作った人・最後に編集した人、版やコメントを書いた人、
  コメントを隠した人・戻した人、ファイルを付けた人、監査イベントが名指す人は、すべてこの deployment の唯一のメンバーに
  なります。元の id は manifest に残り——export が言えた範囲の role・status・表示名・メールを添えて——
  そこに留まります。新しい user pool には、それが解決する先がありません
- **キーワードの行が追いついていなかったページは、追いついた状態で着きます。** posting list は各ページの
  現在の版から作り直し、元でまだ索引されていなかったキーワードには現在の版の時刻を与えます。追いつく
  処理そのものが与えたはずの時刻です
- **ファイルはすべて `ready` です。** 元で `pending` のままで中身があったファイルは、`readyAt` 無しの
  `ready` として着きます
- **集計は、いま残っているリンクで並びます。** 動いている集計は、リンクが外されたあとも最後にリンク
  された時刻を覚えています。作り直した集計には残っているリンクしか無いので、その中で最も新しいものを
  使います

**再開を安全にしているのは、どちらの側の栞でもありません。** export の `progress.json` は自分の ETag に
対して保存されるので、1つの export の2つの起動が両方とも書き続けることはありません。しかし archive が
完全だと言うのは、最後に書かれる manifest です。import は栞を `import-progress.json` という自分の名前で
持ちますが、理由は単純です——sync は export の `progress.json` も連れてくるので、同じ名前なら import は
export の栞を自分のものとして読んでしまいます。栞を失っても失うのは import ではなく最初からの歩き直し
だけです。**どの step も、deployment に実際に何があるかを強整合で読んで判定し、この import が書いたで
あろうものと完全に一致したときにだけ先へ進みます。** 一致しなければ、上書きせずに run を止めます。

## 設計の場所

正本は [Wiki](https://github.com/heavymoons/alayashiki/wiki) で、ページ間が矛盾する場合は
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements) が優先します。実装作業は
[#1](https://github.com/heavymoons/alayashiki/issues/1) で追跡しており、そのチェックリストが第一slice の
完了条件です。

このリポジトリのドキュメントは英語を正本とし、`.ja.md` を対で置きます。片方だけの変更は未完了です。
