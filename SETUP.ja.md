# セットアップ

owner として、自分の AWS アカウントで Alayashiki を起動する手順です。英語版は [SETUP.md](SETUP.md)。
Alayashiki 自体を開発する場合は [DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) を見てください。

> **現状**: 以下の deploy コマンドはまだ存在しません（配布方式を確定する
> [#2](https://github.com/heavymoons/alayashiki/issues/2) 待ち）。Web UI も未実装のため、サインアップと
> 承認は AWS CLI で行います。deploy コマンドが来るまで、デプロイを立ち上げる唯一の方法は
> [DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) の sandbox です。workspace の取得とメンバーの受け入れに
> ついては実装済みで、どのデプロイでも同じように動きます。

## 必要なもの

- 課金が有効な AWS アカウント
- GitHub アカウント（このリポジトリの private なコピーを持つため）

メンバー側に必要なのはブラウザだけです。デプロイされたサイトで登録・サインインします。

自分のマシンには何もインストールする必要がありません。ドキュメントの主経路は AWS CloudShell です。
コンソール内のブラウザターミナルで、サインインした認証情報がそのまま使え、`aws configure` の手順自体が
ありません。

## デプロイ

deploy スクリプトはまだありません。[Distribution](https://github.com/heavymoons/alayashiki/wiki/Distribution)
に記録され [#1](https://github.com/heavymoons/alayashiki/issues/1) のセクション5で追跡しているスクリプトは、
**以下をそのまま自動化するもの**です。それまでは手で行います。**動きます。1コマンドでないだけです。**

**独自ドメインで公開するつもりなら、始める前にドメインを決めてください。** 手順3のウィザードの**中で**
設定する必要があり、あとから変更できません。ここで唯一やり直しの効かない箇所です。その判断のすべては
下の「独自ドメインで公開する」にあります。

1. **空の private リポジトリを GitHub 上に作る。** README もライセンスも入れません。**管理権限を
   持つリポジトリである必要があります** — Amplify の GitHub App はそこにしかインストールできません。

   ```sh
   gh repo create <your-copy> --private        # または Web UI で
   ```

2. **このリポジトリを clone して push し、中身を入れる。**

   ```sh
   git clone https://github.com/heavymoons/alayashiki.git
   cd alayashiki
   git remote rename origin upstream
   git remote add origin https://github.com/<you>/<your-copy>.git
   git push -u origin main
   ```

   ここで `upstream` を設定しておくので、以後のアップグレードは
   `git fetch upstream && git merge upstream/main && git push` です。

   **GitHub の *Use this template* は使いません。** あれは**履歴の無いリポジトリ**を作るので、このリポジトリ
   と**共通の祖先を持ちません**。そうなるとアップグレードは merge ですらなく、git が「無関係な履歴は
   統合しない」と拒否する作業になります。clone なら履歴が残り、**それがアップグレードを常に fast-forward に
   している当のもの**です。fork も使えません。public リポジトリの fork は private にできないからです

3. **Amplify コンソール → 新しいアプリを作成 → GitHub**。初回は認可します。作ったコピーと、デプロイしたい
   ブランチを選びます

   **コンソールから接続することが、IAM service role の作成と CDK bootstrap を代行させる唯一の経路**です。
   別の方法で繋ぐと、それらを自分で書くことになります

   **ウィザードをまだ完了しないでください。** この中でやることが2つあり、**完了した時点で初回ビルドが
   始まります**

   **a. 表示されるビルド設定を確認する。** リポジトリに `amplify.yml` があるので、コンソールは書けと
   言わずにそれを表示するはずです。**バックエンドをサイトより先にデプロイします**。バックエンドが
   `amplify_outputs.json` を書き、サイトはビルド時にそれを読むためです。**コンソールが独自のビルド設定を
   書こうとしたら、そこで止めて報告してください** — バックエンドより先にビルドされたサイトは、どこも
   指していません

   **アプリは静的サイトであって Next.js サーバーではありません。そして Amplify はこれを必ず間違えます。**
   リポジトリに Next.js を見つけて SSR としてホストします。フレームワークの判定としては妥当ですが、
   ここでは誤りです。`next.config.ts` が `output: 'export'` なので、ビルドは `out/` に素のファイルを吐き、
   **サーバーは1つも動きません**。**コンソールにこの設定はありません**。**初回のデプロイは失敗するものと
   思って**、あとから直します。

   **記録されている場所が2つあり、片方だけ直すと壊れたままです:**

   ```sh
   aws amplify get-app --app-id <appId> --query 'app.platform' --output text            # 期待値: WEB
   aws amplify list-branches --app-id <appId> --query 'branches[].framework' --output text  # 期待値: Web

   aws amplify update-app    --app-id <appId> --platform WEB
   aws amplify update-branch --app-id <appId> --branch-name main --framework "Web"
   ```

   そのあと再デプロイします。コンソールから、または:

   ```sh
   aws amplify start-job --app-id <appId> --branch-name main --job-type RELEASE
   ```

   直すまでは、**ビルドは成功してデプロイだけが失敗**します。
   `CustomerError: Can't find required-server-files.json in build output directory` — SSR ビルドしか
   作らないファイルです。

   **これが起きても他は何も壊れていませんし、作り直すものもありません。** 失敗しているのはデプロイ段階で、
   **バックエンドは既にビルドされデプロイされています**。環境変数も user pool も relying party も、
   すべて正しい状態です

   **b. 詳細設定（Advanced settings）で環境変数を設定する** — 独自ドメインで公開するなら:

   ```text
   ALAYASHIKI_WEBAUTHN_RP_ID    alayashiki.example.com
   ```

   **パスキーが束縛されるドメイン**です。スキームもパスも無い素のドメインで、**実際にサイトを公開する
   ドメイン**を入れます。Amplify がブランチに与える `amplifyapp.com` のアドレスのまま使うなら、
   設定不要です（バックエンドが自分で組み立てます）

   **これはこのウィザードの中でなければなりません。** ウィザードを完了するとビルドが始まり、そのビルドが
   Cognito の user pool を作り、**その瞬間に relying party が固定されます**。あとから設定すると
   **次のデプロイが失敗**し、pool の作り直し——**全アカウントの喪失**——が唯一の前進手段になります。
   下の「独自ドメインで公開する」を参照

4. **ウィザードを完了し、ビルドを待ちます。** 初回だけ遅いのは、このアカウントとリージョンで CDK の
   bootstrap を行うためです

   **変数を入れずにウィザードを完了してしまい、まだ誰もアカウントを登録していないなら**、アプリを削除して
   この手順からやり直してください。**いまなら代償はゼロ**です。アカウントができた瞬間から無料ではなくなります

5. Amplify がブランチに与えたアドレスで**サイトを開き、登録**します（「workspace を取得する」）

6. ドメインがあれば**追加**し、検証が通るまで待ちます

7. **`/admin/settings` でこの workspace が何のためのものかを書き**、パスキーについて何と表示されるかを
   確認してから追加します

8. **`/account/keys` で API キーを発行**し、そこに表示される Function URL に MCP クライアントを向けます

**ビルドは成功したのにデプロイが `Can't find required-server-files.json` で失敗したら**、アプリが SSR
プラットフォームになっています。手順3a を参照してください。

**ビルドが失敗したら**、フロントエンドのログはコンソールに、バックエンドの失敗は CloudFormation にあります。
**失敗した nested stack を見つけてそのイベントを読んでください。親スタックはどの子が失敗したかしか言いません。**
コマンドは `DEVELOPMENT.ja.md` にあります。

## workspace を取得する（最初の登録）

デプロイしたサイトを開いて登録します。**最初に登録したアカウントがこの workspace の admin になり、
それ以降は誰も自動確認されません。** これは検査ではなく条件付き書き込みなので、同時に来た2件の
「最初の登録」が両方勝つことはありません。途中で失敗した場合、予約は5分で失効し、次の登録が通常どおり
取得します。リセット操作は不要です。

パスワードは6文字以上で、他に要件はありません（文字種の指定なし）。6 という下限は Cognito 側の
制約で、こちらの選択ではありません。攻撃者に効くのは長さであり、文字種要件は短い単語の予測可能な
置換とメモ書きを生みがちです。

### パスキーと、それが束縛されるドメイン

パスキーはドメインに束縛されます。Amplify の既定ドメインなら**設定するものはありません** — バックエンドが
ビルド環境から自分のドメインを組み立てます（`main` ブランチなら `main.<appId>.amplifyapp.com`）。
ローカルの sandbox にはそのドメインが無いので `localhost` になります。sandbox にはそれが正しい値です。

### 独自ドメインで公開する — 最初のデプロイより前に決める

独自ドメインでパスキーは問題なく使えます。**できないのは、後から切り替えること**です。理由はパスキーを
失うことより深刻です。

```text
[CFNUpdateNotSupportedError] User pool attributes cannot be changed after a
                             user pool has been created.
Resolution: remove `defineAuth` from your backend, deploy, then add it back.
            Note that this will delete any users stored in your UserPool.
```

これは既存の deployment で `ALAYASHIKI_WEBAUTHN_RP_ID` を変更したときに**実際に観測された結果**です。
デプロイが失敗し、提示される唯一の前進手段が**全アカウントの削除**です。**最初のデプロイより前に設定するか、
さもなければ設定しないか**のどちらかです。

**まず relying party を決めます。** スキームもパスも無いドメインです。

**公開するホスト名をそのまま使ってください** — `alayashiki.example.com`。例外は、**その deployment 自身**が
同じ名前の下で複数のホストから公開される場合で、そのときは registrable parent の `example.com` を使います。
relying party は公開ホスト自身か**その registrable suffix** でよく逆はできないので、parent なら両方を
覆えますが、ホスト名は自分しか覆えません。後から広げるのも、他と同じ片道の変更です。

**「alayashiki を同じ親ドメインの下で複数動かすから parent にする」は誤りです。** 2つの deployment が
relying party を共有すると、**ブラウザが片方のパスキーをもう片方でも提示します**。user pool が違うので
必ず失敗しますが、**提示されてから拒否される**のは、そもそも提示されないより悪い壊れ方です。
親が異なる deployment 同士（`alayashiki.you.example` と `alayashiki.yourcompany.example`）は衝突しないので、
この問題は起きません。

**決めたあとは、上のデプロイ手順が既に正しい順序になっています** — 変数はウィザード内の手順3bで入れ、
手順4で始まるビルドがそれを持った user pool を作ります。実際に何になったかを確認するのが手順7で、
**それがパスキー追加より前に置かれているのは意図的**です。

**既に設定せずデプロイしてしまった場合**、直す手段は user pool の作り直しで、**全アカウントが消えます**。
初日、自分のアカウントしかなくデータも無い段階なら**代償はゼロ**です。**後回しにせず今やってください。**
バックエンドのスタックを削除し、変数を設定して、もう一度デプロイします。**他の人がサインアップした後は、
これは安くありません。** だからこの手順が最初に来ます。

**Amplify の既定ドメインなら**、バックエンドがビルドから値を組み立てるので、通常は設定不要です。
**通常は、であって常にではありません。** Amplify の既定サブドメインはブランチの *display name* から作られ、
これはブランチ名で始まるものの変更可能で、**ビルドが公開するのはブランチ名のほう**です。
**誰かがパスキーを登録する前に `/admin/settings` を確認してください。** アカウントが無いうちなら、
間違った値の代償は再デプロイ1回です。

**なぜ独自ドメインを自動取得しないか:** 独自ドメインは最初のデプロイの後に追加され、追加してもバックエンドは
再ビルドされず、1ブランチに複数付けられるので、**追随して正しくなる瞬間がありません**。そして
**後から変更できない値は、誰かが一度だけ行う判断であるべき**で、勝手に動くものであってはなりません。

**サインインできたらパスキーを追加してください。** パスキーはこのサイトのドメインに束縛されるので、
複製しても他所では何の価値もありません。以降のサインインはパスワードを使わなくなります。Cognito は
パスキー登録に認証済みセッションを要求するため、順序は「パスワードで登録 → パスキーを追加 → 以降は
パスキー」になります。

登録により、1回の transaction で workspace・`admin` としての自分の `Member` 行・root ディレクトリ
（`Object`、最初の `ObjectRevision`、`FileFacet`）が作られます。

## この workspace が何のためのものかを書く

**`/admin/settings`** を開いて記述します。書くまでは、接続してきたエージェントに「この workspace は
まだ記述されていない。今のところ唯一の接続先として扱え」と伝えられます。**それが正しいのは、実際に
唯一であるあいだだけ**です。

3つを一度に保存します。

- **Label** — 人のための名前。MCP クライアントの一覧に `alayashiki (your-label)` として出るので、
  **画面上で2つの接続を見分けられる**のはこれです。変更できます。
- **誰が読むか** — プロジェクト / 組織 / 自分だけ。**これは「何を扱うか」とは別の問い**です。1人でやって
  いる会社の組織用 workspace と個人用 workspace は**どちらも全作業を扱い**、どこに属するかを決めるのは
  読者のほうです。
- **扱うプロジェクト** — 素の名前を1行に1つ。空にすれば全作業を扱います。

もう1つ **ref** があります。一度だけ生成され、変わりません。cursor や workspace をまたぐ参照はこれで
刻印されるので、**label を変えても何も壊れません**。

**変更が効くのはエージェントの次の接続からです。** instructions はセッション接続時に渡され、既に持って
いるセッションに入り直す手段はありません。長いセッションは `orient` を呼べば早く気づけます。

alayashiki を1つしか動かさないつもりでも、記述するのに1分かかるだけで instructions が正直になります。
複数動かすなら、それらが噛み合うための前提そのものです（[エージェントを接続する](docs/connecting-agents.ja.md)）。

## 2人目以降を受け入れる

最初の1人以外も同じ画面から登録し、「承認待ち」と表示されます。admin が承認するまで**サインイン
できません**。トークンを一切受け取らないので、認可ルールの不備で素通りする経路が存在しません。
メールは送られず、入力する確認コードもありません。承認は workspace の内側で行います。

承認は **`/admin/members`** で行います。待機中の人が一覧されます。承認するとその人の `Member` 行が
`member` として作られ、誰がいつ誰を承認したかが `/admin/audit` に記録されます。

同じ画面で昇格・降格・ban も行えます。**最後の管理者は降格も ban もできません** — role を変更する
transaction の中で数を検査しているので、2人の管理者が同時に互いを降格させて管理者ゼロにすることも
できません。

メンバーシップがこのシステムの唯一の境界です。workspace の内側にアクセス制御はありません。すべての
メンバーとエージェントが workspace の全データを見ます。それを許容できるのは履歴があるからで、
リビジョンを残さずに何かを消すことはできません。

## メール検証は意図的に無効

Cognito は auto-verified attribute を持ちません。確認コードがメールで届くと、登録した本人が自分で
確認でき、上の承認を素通りできてしまいます。

代償は実在するので把握しておいてください。承認された人のメールアドレスは未検証で始まり、**未検証
アドレスではパスワードリセットが使えません。** 検証前にパスワードを忘れた人は締め出されます。Web UI
では承認後に検証へ誘導しますが、それまでは admin が直接パスワードを設定できます。

```sh
aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username teammate@example.com --password 'An0therPassw0rd!' --permanent
```

## アップグレード

アップグレード用のコマンドはありません。**必要もありません。**

```sh
git remote add upstream https://github.com/heavymoons/alayashiki.git   # 最初の1回
git fetch upstream
git merge upstream/main        # あるいはタグ
git push                       # Amplify がビルドします
```

アップグレードは `git pull upstream <tag>` と push で、常に fast-forward です。owner 固有の値は
リポジトリで一切 track しないため、upstream の変更と衝突する自分の変更が存在しません。設定は
デプロイ時引数・インフラ設定・管理 UI にあり、tracked ファイルには置きません。

**bootstrap は再実行されません。** 完了済みの予約は claim 条件のどちらの枝にも一致しないため、
アップグレードで2人目の admin が生まれることはありません。

## 撤去する

Amplify コンソールでアプリを削除します。バックエンドのスタックも一緒に消え、その中のすべて——workspace、
履歴、アカウント——が消えます。**取り消しも書き出しもありません。** 残したいものがあるなら、先に API から
読み出してください。

S3 バケットは設定によっては残ります。ストレージ料金を止めたいなら、残っていないか確認して空にしてください。

1コマンドの teardown は [#1](https://github.com/heavymoons/alayashiki/issues/1) のセクション5に含まれます。
sandbox の削除は `pnpm sandbox:delete` です（[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md)）。
