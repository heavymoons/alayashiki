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
pnpm build    # Web UI の static export
```

`pnpm test` と `pnpm lint` は AWS を必要としません。純粋な部分（index キーの形、正規化、inline 保存の
境界）と、backend 定義の型を検証します。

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

**worker 数は固定しません。** vitest の既定は `availableParallelism - 1` で、
その数がこれらのテストに何をするかは測ってあります。自前の timeout を持たない
テストのうち最も遅いものが、**4 workers で 713 ms、9 で 2065 ms**（10コアの
マシンでの既定）、**16 で 5081 ms** でした。最後は旧来の5秒の予算を超えており、
まさにこれがかつての失敗の形です。全 worker が同じデータベースを待つので、
worker を足すたびに伸びます。GitHub の `ubuntu-latest` は 4 vCPU なので CI は
3 workers で動き、上の中で最も安全な領域に入ります。**上げる方向が危険です。**
worker を増やしてもデータベースが速く答えるようにはならず、1つ1つの要求が
長く待つようになるだけです。

## CI

[.github/workflows/check.yml](.github/workflows/check.yml) は `main` への push と
すべての pull request で、4つの job として動きます。

- `unit` — `pnpm test`
- `lint` — `pnpm lint`
- `build` — `pnpm build`
- `integration` — `pnpm ddb:start`、DynamoDB Local が応答するまでの待機、
  `pnpm test:integration`、そして何があっても `pnpm ddb:stop`

**この4つの名前が required check です。** branch protection は名前で参照するので、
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

## バイト列の関係を入れる順序

`ObjectBlob` は、あるオブジェクトが名指したことのある S3 のバイト列を1行ずつ持ちます。消すものは
すべてこれを読みます。バイト列が書かれ始めたあとに追加したので、**行が無いことを根拠に何かを消す
前に、行のほうが追いつく必要があります。** 以下の順序は提案ではありません。各段が次の段を安全に
します。

1. **「予約が先」の writer をデプロイする。** バイト列を書く経路 — `initiateUpload`・
   `completeUpload`・`putFile`・`storeBody` — はすべて、キーを名指す行を先に書きます。以後、
   名指されないものは新たに生まれません
2. **待つ。誰もやりたがらない段です。** 2つの時計が尽きるのを待ちます。旧コードで起動した Lambda が
   まだ走り得る最大時間と、最後の旧 `initiateUpload` が配った予約窓（`RESERVATION_MS`、1時間）＋
   返した署名付き PUT の寿命です。**ここを飛ばすと backfill は無意味になります。** 走査が終わり、
   印が立ち、そのとき動いていた旧 writer が「もう全部名指されている」と言う印の裏で、名指されない
   バイト列を作ります。この穴は自然には塞がりません。以後、誰も見に来ないからです
3. **backfill を手で動かす。** `backfill-blobs` にスケジュールを与えていないのは、まさにこのため
   です。誰かが指させる時点で起きる必要があります。リビジョンと Artifact を走査して欠けている行を
   書き、生きているタグ行から `TagStat` / `TagPair` を作り直し、そのあと**再走査**します。再走査で
   名指されないものが0だったときにだけ `complete` の印を書きます。途中の位置を覚えるので、
   `complete: true` と答えるまで何度でも起動してください。

   ```sh
   aws lambda invoke --function-name <Amplify が backfill-blobs に付けた関数名> /dev/stdout
   ```

   `missing` が0より大きいと答えた場合、印は永久に立ちません。書き込みの pass が拾うはずだった
   ものを拾えていない、ということです。押し切らずに `BackfillState` の行を消して最初からやり直して
   ください

   **同じ起動が、もう1つの修復を別の印付きで運びます。** `FindingCurrent` は、finding が current
   である `(anchor, type, subject)` 1つにつき1行を持ち、`record_finding` は新しい finding が何を
   退役させるかをここから決めます。ベーステーブルのパーティションを強整合に読むのは、置き換える前の
   検索が anchor ごとに結果整合な1ページから答えていて、別 subject の新しい finding が50件積もった
   途端に本当の前任を見失っていたからです。これができる前に書かれた finding には行が無いので、
   オブジェクトを走査して書く pass を置きます。その印は `complete` ではなく
   **`complete-finding-current`** です。この deployment は何年も前に `complete` を立てているかも
   しれず、その印が立っている run は何もしないからです。最上位の `complete: true` は3つの論理積なので
   「complete と答えるまで起動する」で変わらず足ります。横に並ぶ `blobs`・`findings`・`dates` が、
   どの修復がまだ途中なのかを言います（`dates` は後述の期日の移行です）

   **語彙の pass は、それ以前にずれた分の修復でもあります。** count はどの書き込みでも best-effort
   に維持されていたので、失敗したところでは足りないままですし、0になった行が消えたことは一度も
   ありません。削除はもうそのやり方をしません——同じトランザクションで負債を記録し、worker が
   実行します——が、それ以前にずれた分を遡って直すものは他にありません。この pass がその修復で、
   再実行できるのはまさにそのためです。`BackfillState` の行を消してもう一度起動すれば、実際に
   存在する `ObjectTag` からすべてのタグを数え直し、担い手を失った行を落とします

   **走らせる前に、開いている cleanup job が無いことを確かめてください。** この pass は count を
   絶対値で書くので、途中まで適用された `vocabulary` job が開いていると、残りの減算があとから乗り、
   共有タグの count が真値より下がります。`CleanupJob` のパーティションがその問いに強整合で答え、
   `reconcile-artifacts` が1時間以内に空にします
4. **持ち主不明のバージョンの掃除は、印を見て自分で開きます。ただし1日遅れて。**
   `reconcile-artifacts` は毎回この印を読みますが、動くのは**印が立ってから、バイト列に課すのと
   同じ猶予が過ぎたあと**です。backfill は base table に対する verify が通った瞬間に印を立てますが、
   その数秒前に書いた行が、掃除が引く index にまだ届いていないことがあります。**そしてその行が
   名指しているのは、他に誰も名指していないキーそのものです。** 印が落ち着いていれば、1日以上前の
   `committed/` のバージョンで、`Artifact` 行が無く、`ObjectBlob` にもそのキーを名指す行が無いものを
   消します。これは `putFile` がバイト列を書いたあとトランザクションの前に落ちて残したものです。
   purge はオブジェクトから辿るので、これを回収できたことは一度もありません
5. **そして purge。門は2つあります。** request はこの印を実際に読みます。`purgeObject` は backfill が
   終わり、**かつ**掃除と同じ猶予ぶん落ち着くまで拒みます。`ObjectBlob` より前に置かれたファイルは
   バイト列を名指していないので、その purge は成功したと答えながらバケットに全バージョンを残すから
   です。2つ目の門は [amplify/shared/constants.ts](amplify/shared/constants.ts) の `PURGE_ENABLED`
   で、**`true` です**。worker が入ったときに反転しました。request は中身を読めなくして job を書き、
   1時間ごとの `reconcile` がその job を4つの phase — 語彙の訂正、そのオブジェクトが名指した全キーの
   全バージョンと delete marker、全リビジョンの redaction、そして relation を消して job を閉じる前に
   空で返らなければならない再走査 — に通します。手順3に達していないデプロイや、worker を信用できない
   理由があるデプロイは、コードを外すのではなくこの定数を `false` に戻します。worker が無いまま
   request が commit すると後半が存在せず、中身は読めなくなり、job は永久に閉じず、バイト列は残り、
   そのオブジェクトのタグは語彙から除外されたままになります。2つの拒否はどちらが答えたかを
   メッセージとログの `reason`（`not-enabled` / `backfill-unsettled`）で言います

   **人が purge を頼む場所。** ファイルそのもの、`/files` です。ファイルを開くと、置いた本人か
   admin にだけ、履歴の下に *Destroy the content…* が出ます。押すと、何が壊れて何が残るかを言う
   確認が挟まります。他の経路はありませんし、作るつもりもありません。`purgeObject` は
   `identity.sub` だけを見て `actorId` 引数を持たないので、IAM 署名の呼び出しは誰も名乗れず拒まれ、
   purge は MCP のツール一覧にも出ません

   **どの拒否を見ているのか。** 区別できる拒否は5つあり、画面は1つの文言を5回使うのではなく
   それぞれの言葉で出します。
   **5つとも何も壊しません**——どれもトランザクションより前か、トランザクション全体としての拒否なので、
   拒否は「半分だけ済んだ purge」ではなく「起きなかった request」です:

   - `purge is not enabled in this deployment` — 上の定数が `false`。worker をデプロイして戻します。
     ログの `reason` は `not-enabled`
   - `purge cannot run until the ObjectBlob backfill has finished and settled` — 手順3 がこの環境で
     終わっていないか、終わってから `SWEEP_GRACE_MS` 経っていません。`backfill-blobs` を
     `complete: true` と答えるまで起動し、1日置きます。ログの `reason` は `backfill-unsettled`
   - `this file changed while the purge was being prepared` — read とトランザクションの間に誰かが
     このファイルに書きました。request はタグを読んだバージョンに自分を縛るので拒みます。
     もう一度頼むこと、それだけが直しです
   - `a purge is for whoever placed this file, or for an administrator` — どちらの軸にも当たりません。
     ログの `reason` は `not-creator-or-admin`。隣にエージェントの呼び出しの `no-subject` と、
     active でないアカウントの `not-a-member` があります
   - `purge is held by a workspace transfer: <kind> <transferId> (phase <phase>)` — export か
     import が `Workspace` 行に hold（`transferKind` / `transferId` / `transferSince` /
     `transferPhase`）を置いています。`exports/` や `imports/` の下の archive は、purge が届かない
     中身の複製だからです。hold は purge 自身のトランザクションの条件です——live なファイルでは
     `treeVersion` の更新に、tombstone では `ConditionCheck` に、どちらも先頭に置きます——なので、
     purge が読んだ直後に取られた hold もすり抜けません。もう一度頼んでも通りません。export なら
     その `transferId` の `delete` を起動し（archive を消して hold を外します）、import なら完了まで
     走らせます（同じことをします）。tree も同時に変わっていた場合は、長く続く方であるこちらを
     返します。ログの `reason` は `transfer-held` で、`transferId`・kind・phase を添えます

   最初の2つと最後の1つはデプロイの答えで、どのファイルでも同じです。間の2つはこのファイルと
   この呼び手の話です。これを1つの文言にまとめると、実際には「1人が1ファイルを purge できなかった」だけなのに
   「このワークスペースでは purge が何もできない」という結論に至ります

**呼び手に新しく見える拒否が3つあります。** どれも「どうすればよいか」を言います:

- `an anchor has to name where the work is: repo: url: project: — topic:x does not`。
  `record_finding` はこの3つの namespace を自分のエラー文言で書かれた当初から約束しながら、一度も
  検査していませんでした。`FindingCurrent` はこれで分割されるので、他の namespace を anchor にすると
  その anchor の行が無く、見つかりもせず退役もされません
- `at most 5 anchors: 7 distinct ones were given`。`find_context` が常に読み側に掛けていた上限を
  書き側にも掛けます。退役は anchor ごとに厳密な読み1回と行1本を要します。先に重複を除くので、
  同じ anchor を2回渡しても枠は減りません
- `a finding may be current under at most 5 anchor and type pairs`。これは**増加**を縛るもので、
  大きさを縛るものではありません。すでに超えているノート——旧仕様に上限は無く、`type:` タグ2つでも
  同じ状態になります——は編集も retag も、そして何より**縮小**もできます。いま主張している数より
  増える書き込みだけを拒みます

**索引に入れると身動きが取れなくなる finding は、そもそも索引に入れません。** 旧仕様が許した
「20 anchors × 4 durable types」のノートは索引80行になり、索引化するとそのノート自身の削除が110操作、
退役が111操作になって、DynamoDB の100操作という硬い上限を超えます。**トリム自体も同じ大きさの書き込み
なので、抜け道が全部塞がります。** そこで pass は索引化を拒み、`backfill.finding_blocked` に
オブジェクトと件数を記録し、再走査は `backfill.finding_blocks_flag` を記録して**1件でも残っている限り
印を立てません**。これがそのノートを扱える状態に保ちます——印が下りている間 `record_finding` は検索の
経路のままで、それは今も退役できますし、行が無いのでそのノートへの書き込みは安いままです。5組まで
縮めて `BackfillState` の行を消し、もう一度起動してください。

**`record_finding` も同じ形で門を持ちますが、拒まずに従来の答えに倒れます。**
`complete-finding-current` が立って `SWEEP_GRACE_MS` 経つまで、退役は以前どおり——50件の検索——で
決めます。行がまだ無い表を厳密に読めば、静かに、確信を持って何も退役させないからです。経ったあとは
索引パーティションの積集合で決めます。行そのものはこのコードをデプロイした時点から、タグと同じ
トランザクションで書かれます。それが2つの半分をどちらの順で出しても安全にしています。

3・4・5 はデプロイではなく印で開くので、backfill を動かす前に掃除をデプロイしても、backfill が
そう言うまで何も起きません。5 は印と定数の両方で開き、人が動かすのは定数だけです。
**コードで強制できないのは2の待ち時間だけで、だからここに書いてあります。**

## 期日を「日」にする

期日はもともと瞬間でした。`new Date("2026-09-02")` は UTC の0時なので、タスク画面は
`2026-09-02T00:00:00.000Z` を保存していました——東京では露見せず、カリフォルニアでは**9月1日**に
見えます。いまは `YYYY-MM-DD` で、**形と、その日が実在すること**の両方を、期日を書ける3つの入口
すべてで検証します。`createObject` / `updateObject` / `clarifyTask`——MCP の `create_object` と
`clarify_task`、ブラウザのタスク画面です。

順序は上と同じ形で、こちらのほうが短くなります。ここでは「無いこと」を根拠に動くものが無いからです。

1. **先に deploy します。** 以後、3つの入口は日でないものを拒むので、旧形式が新しく生まれることは
   ありません。**混在している間、両方の形式が正しく読めて正しく並びます。** `statusDueSk` は日付を
   先頭に置き、2つの綴りは「どの日か」を決める10文字より後ろでしか違わないので、移行の途中で読んだ
   一覧も日付順のままです。**保存もまた、読み継いだ日付を変換します**——ほとんどの保存は期日を
   渡されず、読んだ値をそのまま書き戻すので、移行の前に読んで移行の後に確定した writer は、印が
   立った後に instant を書き戻してしまいます。`storedDueAt` が `readLegacyDueAt`——移行と同じ
   問い——を、facet を組み立てる唯一の場所で尋ねます。決められない値は**触らずに書き戻す**ので、
   その行は数えられたままです
2. **そのあと backfill を走らせます。** 同じ Lambda、同じ指示——`complete: true` と答えるまで起動
   します。答えは `blobs` / `findings` の横の `dates`、印は **`complete-due-dates`** です。1行につき
   1回の条件付き書き込みで日付とソートキーを一緒に直し、走査中に生きた writer が動かした行には
   譲り、2回目は何も書きません

**変換しないものこそが本題です。** 自動で日に変えるのは **UTC の0時ちょうど**だけ——web UI が
書いていた形で、その日付に疑いが無いからです。説明は単に「ISO 8601」だったので
`2026-09-02T23:00:00-08:00` のような値も保存できました。正規化すれば3日、文字列上の日を採れば2日で、
**どちらが元の意図かを記録したものはありません。** 推測すれば、誰かの期日を黙って1日動かすことに
なります。したがってそれ以外は**落とすのでも書き換えるのでもなく、数えます。** それぞれ、何が
おかしいのかをログに名指しします。

- `backfill.due_date_unconvertible` の `form: offset` —— オフセット付きの瞬間
- `form: non-midnight` —— 0時でない瞬間
- `form: impossible` —— 形は合っていて実在しない日（`2026-02-30` など）
- `form: unreadable` —— そもそも日付でない値
- `form: unreadable-key` —— 末尾がそのオブジェクト自身の id ですらない `statusDueSk`。差し替えるべき
  日付がそこにありません。**キーを `#` で分割しません。** `dueAt` は無検証だったので値そのものが
  `#` を含み得ます。日付の後ろに続くものを**右から**認識します

**`statusDueSk` には2つの形があり、移行は両方を読みます。** 最初のコミットから `b29c06c`
（2026-08-30）までは `{dueAt}#{objectId}` でした。そのコミットが `{createdAt}` と capture 内の位置を
間に入れ、既に書かれていた行はそのままにしました——*"Existing rows keep the old key until next
written."* 以後書き直されていない行は、いまも2要素です。長いほうを先に試し、変換した行は元の要素数を
保ちます。どちらも先頭の日付で並び、この索引はそれしか読まれません。

印を決める再走査は自分のイベント `backfill.due_date_unmigrated` を出し、こちらは `form` ではなく
`fault` を持ちます。4つは上の `form:` がパスの後も残ったもので、残る2つは再走査だけが出します。

- `fault: key-disagrees` —— キーの中の日付と `dueAt` が違う。今日これを書くものは無く、変換もキーの
  書き換えも拒まれた行がこの形で残ります
- `fault: midnight` —— **変換できたはずなのに残っている**値。キーのところでパスが止まったという意味
  です。他と違って「決められない値」を指しておらず、**最初に見るべきはこれ**です——これで数えられた
  行は、誰かの曖昧な期日ではなく、バグか、誰にも読めないキーです

**1件でも残っていれば印は立ちません。** 意図的です——この印は「このワークスペースの期日はすべて日で
ある」と言うものだからです。ログを読み、それぞれが何を意味していたかを決め、そのタスクを直し、
`BackfillState` の行を消してもう一度走らせてください。

## 設計の場所

正本は [Wiki](https://github.com/heavymoons/alayashiki/wiki) で、ページ間が矛盾する場合は
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements) が優先します。実装作業は
[#1](https://github.com/heavymoons/alayashiki/issues/1) で追跡しており、そのチェックリストが第一slice の
完了条件です。

このリポジトリのドキュメントは英語を正本とし、`.ja.md` を対で置きます。片方だけの変更は未完了です。
