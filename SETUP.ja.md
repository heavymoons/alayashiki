# セットアップ

[English](SETUP.md) · **日本語**

owner が自分の AWS アカウントで alayashiki を起動する手順です。alayashiki 自体を開発する場合は
[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) を見てください。

## 必要なもの

- 課金が有効な AWS アカウント
- GitHub アカウント（このリポジトリの private なコピーを持つため）
- `git` と GitHub CLI（手順1と手順2で使います）

手順2より後は Amplify コンソールとブラウザだけです。何もインストールしたくないなら、両方のツールと
サインイン済みの認証情報がある AWS CloudShell を使えます。メンバーに必要なのはブラウザだけです。

## デプロイ

インストーラはなく、作る予定もありません（[#2](https://github.com/heavymoons/alayashiki/issues/2)）。
このリポジトリを自分のアカウントにコピーし、Amplify にそれを指させます。

**独自ドメインで公開するなら、始める前にドメインを決めてください。** 手順3でパスキーの relying party ID を
設定します。ユーザープールの作成後は変更できません。ドメイン自体は手順6で追加します。
「独自ドメインで公開する」を見てください。

1. **空の private リポジトリを GitHub に作る。** README もライセンスも入れません。Amplify の GitHub App は
   管理権限のあるリポジトリにしかインストールできないので、管理権限が必要です。

   ```sh
   gh repo create <your-copy> --private        # または Web UI で
   ```

2. **このリポジトリを clone し、コピーへ push する。**

   ```sh
   git clone https://github.com/heavymoons/alayashiki.git
   cd alayashiki
   git remote rename origin upstream
   git remote add origin https://github.com/<you>/<your-copy>.git
   git push -u origin main
   ```

   GitHub の *Use this template* は使わないでください。履歴が無くなり、後のアップグレードが「無関係な
   履歴」として失敗します。fork は private にできません。

3. **Amplify コンソール → 新しいアプリを作成 → GitHub**。必要なら認可し、コピーとデプロイするブランチを
   選びます。コンソールから接続すると、IAM service role の作成と CDK bootstrap を代行してくれます。

   **ウィザードはまだ完了しないでください。** 完了すると初回ビルドが始まります。

   **a. ビルド設定を確認する。** コンソールにはリポジトリの `amplify.yml` が表示されるはずです。これは
   サイトより先にバックエンドをデプロイします（サイトはビルド時に `amplify_outputs.json` を読むため）。
   コンソールが独自のビルド設定を出してきたら止めてください。サイトがどこも指さなくなります。検出された
   フレームワークは変更不要です。

   **b. 詳細設定（Advanced settings）で環境変数を設定する。**

   ```text
   ALAYASHIKI_WEBAUTHN_RP_ID    alayashiki.example.com
   ```

   独自ドメインで公開する場合だけ設定します。パスキーが束縛される、スキームもパスも無いドメインです。
   **ここで設定する必要があります** — 初回ビルドが Cognito の user pool を作り、値を固定します。
   `amplifyapp.com` のアドレスのまま使うなら設定不要で、バックエンドが組み立てます。

   ```text
   ALAYASHIKI_ALARM_EMAIL       you@example.com
   ```

   アラームの送り先です。未設定でもアラームは作られますが、誰にもメールは届きません。こちらは後のデプロイで
   いつでも設定・変更できます。「止まったことを知る」を見てください。

4. **ウィザードを完了する。** 初回ビルドは、このアカウントとリージョンで CDK の bootstrap を行うため遅く
   なります。

5. Amplify がブランチに与えたアドレスで**サイトを開き、登録する**（「workspace を取得する」）。

6. ドメインがあれば**追加**し、検証が通るまで待つ。

7. **`/admin/settings` で workspace を記述**し、誰かがパスキーを追加する前に、表示されるパスキーの
   ドメインを確認する。

8. `ALAYASHIKI_ALARM_EMAIL` を設定したなら、**購読を確認する。** 初回デプロイ後に AWS が確認リンクを
   送ります。**開くまでアラームは届きません。**

9. **最初のページを日本語にしたいなら、先に `/account` で日本語を選ぶ**（「最初のページと、その言語」）。

   そのうえで **`/account/keys` で API キーを発行**し、表示される Function URL に MCP クライアントを向け、
   **`read_page({title: "Home"})` を呼びます。** 接続できただけでは確認になりません。`tools/list` と
   `initialize` はテーブルを読まずに応答するからです。Home の本文が返れば、resolver とテーブルが動いて
   います。

**確認は手順5と手順9だけです。** 登録で Cognito・sign-up トリガー・DynamoDB を、`read_page` で
Function URL・resolver・テーブルを通ります。サイトが上がらない場合は Amplify のビルドログに理由が出ます。
ほぼ必ずビルド設定です（手順3a）。

## workspace を取得する（最初の登録）

デプロイしたサイトを開いて登録します。**最初に登録したアカウントが admin になり、それ以降は誰も
自動確認されません。** 取得は条件付き書き込みなので、同時に2件登録しても両方は勝ちません。途中で
失敗した場合は5分で取得が失効し、次の登録が取得します。リセット操作は不要です。

パスワードは6文字以上です。文字種の要件はありません。

登録すると、1回の transaction で workspace と、`admin` としての自分の `Member` 行が作られます。

### パスキーと、それが束縛されるドメイン

パスキーはドメインに束縛されます。Amplify の既定ドメインなら**設定は不要**で、バックエンドがビルドから
組み立てます（`main` ブランチなら `main.<appId>.amplifyapp.com`）。ローカルの sandbox は `localhost` です。

**誰かがパスキーを登録する前に `/admin/settings` を確認してください。** Amplify の既定サブドメインは
ブランチの *display name* から作られ、ビルドが見るブランチ名と違うことがあります。アカウントが無いうちなら、
間違っていても再デプロイ1回で済みます。

**サインインできたらパスキーを追加してください。** Cognito はパスキー登録に認証済みセッションを要求する
ので、順序は「パスワードで登録 → パスキーを追加 → 以降はパスキーでサインイン」です。

### 独自ドメインで公開する — 最初のデプロイより前に決める

relying party（スキームもパスも無いドメイン）は user pool の作成時に固定され、あとから変更できません。
手順3bで `ALAYASHIKI_WEBAUTHN_RP_ID` に設定し、パスキーを追加する前に手順7で確認します。

- **公開するホスト名をそのまま使います**（例: `alayashiki.example.com`）。
- registrable parent（`example.com`）を使うのは、**この1つの** deployment をその下の複数のホストから
  公開する場合だけです。relying party は公開ホストか、その registrable suffix でなければならず、逆は
  できません。
- **同じ親ドメインの下で alayashiki を複数動かすから、という理由で parent にしないでください。**
  relying party を共有した deployment 同士では、片方のパスキーがもう片方でも提示され、失敗します。
  親が異なる deployment 同士は衝突しません。

独自ドメインは自動では検出しません。最初のデプロイの後に追加され、追加してもバックエンドは再ビルドされず、
1ブランチに複数付けられるからです。

## この workspace が何のためのものかを書く

**`/admin/settings`** で workspace を記述します。記述するまで、接続したエージェントには「未記述なので、
唯一の接続先として扱う」と伝えられます。

3つを一度に保存します。

- **Label** — 人のための名前。MCP クライアントの一覧に `alayashiki (your-label)` と出ます。変更できます。
- **誰が読むか** — プロジェクト / 組織 / 自分だけ。どこに書くかはこれで決まり、「何を扱うか」とは別の
  問いです。
- **扱うプロジェクト** — 素の名前を1行に1つ。空なら全作業です。

label と各プロジェクト名は1行でなければなりません。改行・タブ・その他の制御文字はどこにあっても保存を
拒否し、label の前後の普通の空白は取り除きます。以前の版で保存された値はそのまま残し（古いバックアップも
復元できます）、表示するときに無害にします。label は1行に畳み、プロジェクト名にそのまま1行で表示できない
ものがあれば、プロジェクト名を保存し直すまで一覧を表示せず、人に確かめるようエージェントに伝えます。

workspace には **ref** もあります。一度だけ生成されて変わらず、cursor や workspace をまたぐ参照に使われる
ので、label を変えても何も壊れません。

**変更が効くのはエージェントの次の接続からです。** alayashiki を複数動かすなら、この記述がそれらを
噛み合わせます（[エージェントを接続する](docs/connecting-agents.ja.md)）。

## 最初のページと、その言語

新しい workspace は6つのページから始まります（[#174](https://github.com/heavymoons/alayashiki/issues/174)）。
**英語**（`Home`、`Rules`、`What the server decides`、`Template:issue`、`Template:subject`、
`Growing the contents`）か、**日本語**（`Home`、`規約`、`サーバが決めていること`、`Template:issue`、
`Template:主題`、`目次の育て方`）です。

- **言語は、最初のエージェントが接続したときに一度だけ決まります。** 接続したメンバーが `/account` で
  保存した言語で、無ければ英語です。ブラウザの言語は使いません。日本語にするなら、最初のキーを発行する前に
  `/account` で選んでください。
- **決まった言語は、最初のページを書く前に `Workspace` の行の `seedLocale` に残ります。** seed が
  終わっていない workspace の export は、これを `workspace.json` で運びます（archive の版 4。古い
  deployment は拒否します）。途中で止まっても、次の接続は誰のものでも同じ言語で続け、6つのページが
  混ざることはありません。
- **すでにあるページが優先です。** 言語を残す前に止まった seed（この版より前のもの（すべて日本語）や、
  言語を運ばない archive から import したもの）は、ページが属する組で仕上げます。手がかりは、片方の組に
  しか無いタイトルと、片方の組のページにリンクしている `Home` です。
- **推測しないと決められないときは、何も作りません。** 両方の組のページがある、残っている言語がページと
  食い違う、`en` でも `ja` でもない、`Workspace` の行が無い、のいずれかの場合です。人がページを手で
  仕上げるか `seedLocale` を正しくするまで、接続のたびにログに `seeds.locale_refused` とその理由が出ます。
- **何も上書きしません。** 同じタイトルのページを誰かが先に書いていれば残します。この仕組みより前に
  seed を終えた workspace はそのままです。後から言語を切り替える仕組みは無いので、ページを編集してください。
- **画面は各メンバーが選んだ言語で表示され**、ページは書かれた言語のままです。新規ページの画面は、
  document のテンプレートを `Template:主題` と `Template:subject` のどちらからでも読みます。

### ほかの言語にする

英日以外の組はありません。**ページが置かれた後で、エージェントに翻訳を頼みます。** たとえば:

> `規約`、`サーバが決めていること`、`Template:issue`、`Template:主題`、`目次の育て方`、`Home` を
> <言語> に訳してください。それぞれ `read_page` で読み、読んだ `currentRevisionId` を
> `expectedRevisionId` に渡して `write_page` で書き戻してください。意味はそのまま保ち、決まりを足したり、
> 削ったり、弱めたりしないでください。次のものは変えないでください: バッククォートやコードブロックの
> 中身、ツール名とフィールド名（`read_page`、`expectedRevisionId` など）、キーワードの接頭辞
> `repo:`、`url:`、`project:`、`topic:`、`#12` のような issue の参照、数値と大きさ、タイトルの `Home`、
> `Template:issue`、`Template:主題`（サーバと画面がタイトルで読みます）。ほかのページを改名するなら、
> そのページへの `[[リンク]]` を同じ作業ですべて直し、古いタイトルに、本文が `→ [[新しいタイトル]]`
> だけのリダイレクトを残してください。テンプレートでは、枠（コードブロック）の中身は訳し、枠は残して
> ください。「下の枠の中を写して」という語句はそのまま残し、訳はその横に添えてください。それぞれの
> 変更の1行の要約を `comment` に書いてください。

**そのあと、ご自身で確かめてください。翻訳を検証する仕組みはありません。** 特に
`サーバが決めていること` は、サーバの動作を正しく説明していなければなりません。`page_history` に元の版が
残るので、比べることも戻すこともできます。「下の枠の中を写して」（英語では "copy what is in the box
below"）は残してください。新規ページの画面はこの語句の後の枠だけを取り出し、無いとテンプレート全体から
始まります。

## 2人目以降を受け入れる

最初の1人以外も同じように登録し、承認待ちになります。**admin が承認するまでサインインできません**
（トークンを受け取りません）。メールや確認コードはありません。

admin は **`/admin/members`** で承認します。承認するとその人の `Member` 行が `member` として作られ、
`/admin/audit` に記録されます。

**承認待ち一覧のアドレスは未検証で、本人が自分で決めたものです。** これから招く同僚になりすまして登録する
ことは誰にでもでき、アドレスが username になるので、本物の同僚はそのアドレスで登録できなくなります。
承認する前に、すでに信頼している手段で本人確認をしてください。画面も確認を求めます。招待や所有確認と
いった根本対応は [#114](https://github.com/heavymoons/alayashiki/issues/114) で追跡しています。

同じ画面で昇格・降格・ban もできます。最後の管理者は降格も ban もできません。変更と同じ transaction で
数を検査するので、2人の管理者が同時に互いを降格させることもできません。

**各メンバーは `/account` で表示名を設定できます。** ほかのメンバーには、ページと履歴で「メンバー」と
ID の先頭の代わりにその名前が出ます。ほかのメンバー全員が読めるのはこれだけで、アドレス・役割・ban の
有無は `/admin/members` にしか出ません。ban されたメンバーの名前も、その人が書いたものには出続けます。
エージェントには ID が届きます。

メンバーシップが唯一の境界です。workspace の内側では、すべてのメンバーとエージェントがすべてを見ます。
履歴があるので、痕跡を残さずに何かを消すことはできません。

## そもそも置くべきでなかった中身

版は取り下げられず、削除したページも版を残します。**ページにはまだ purge がありません**
（[#86](https://github.com/heavymoons/alayashiki/issues/86)）。wiki 以前のファイルの purge は、
ファイルと一緒に外しました（[#159](https://github.com/heavymoons/alayashiki/issues/159)）。

**alayashiki に届いた認証情報は rotate してください。** 気づいた頃には、エージェント、モデルプロバイダ、
セッションの記録が複製を持っており、ここの複製を消しても取り消せません。

**ページのファイルはまだ消せません**（#163）。アプリには `PageFile` の行やバケットの `files/` の
バイト列を消すものが無く、ページを削除しても消えず、その prefix に効くライフサイクルの規則もありません。
アカウントに入れる人がバケットから手で消す必要があり、それまではメンバー全員とそのエージェントが
ダウンロードできます。ダウンロードの URL は5分、アップロードの URL は15分で切れ、どちらも保存されません。

**`/admin/audit` には、これまでに行われた purge がすべて残っています。** メンバーシップの変更と並んで、
誰が・いつ・どのオブジェクトを・どの job で、が分かります。行を消す操作は無く、読み出す関数は書き込めません。

## メール検証は意図的に無効

Cognito は auto-verified attribute を持ちません。確認コードをメールで送ると、登録者が自分で確認して承認を
素通りできてしまうからです。

そのため、承認されたメンバーのアドレスは未検証で始まり、**未検証のアドレスではパスワードリセットが
使えません。** サインインするとトップページから検証できます。締め出された人には、admin が直接パスワードを
設定することもできます。

```sh
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?starts_with(Name, 'amplify')].Id" --output text)

aws cognito-idp admin-set-user-password \
  --user-pool-id "$POOL_ID" --username teammate@example.com --password 'An0therPassw0rd!' --permanent
```

## 止まったことを知る

CloudWatch のアラーム3本が `reconcile` を見ています。毎時走る sweep で、ページの書き込みが残したキーワードの
行を追いつかせ、キーワードの集計をその行と突き合わせます。このデプロイで唯一、自分で動くものです。

- **`ReconcileInvocationFailed`** — 関数そのものが失敗した（壊れたデプロイ、足りない権限、ハンドラが
  走る前のエラー）。
- **`ReconcilePassFailed`** — sweep の2つのパスの1つが失敗し、封じ込められた。もう1つは走っています。
  詳細は `reconcile.pass_failed` のログ行にあります。**いちばん重要なのがこれです。** 封じ込められた失敗は
  Lambda のエラーにならず、他の何も報告しません。
- **`ReconcileNotRunning`** — 3時間 `reconcile.finished` のログ行が無い（スケジュールの無効化、
  スロットル、デプロイで失われたトリガー）。

**`ALAYASHIKI_ALARM_EMAIL` を設定すれば、アラームは SNS トピック経由でそのアドレスに届きます。**
複数人に届けたいならグループや転送アドレスを使ってください。設定しなくてもコンソールでは赤くなりますが、
誰にも知らされません。

**購読は、誰かが確認リンクを開くまで `PendingConfirmation` のままで、それまでアラームは届きません。**
確認方法:

```sh
aws sns list-subscriptions --query \
  'Subscriptions[?Protocol==`email`].{Endpoint:Endpoint,Arn:SubscriptionArn}'
```

あとでアドレスを変えるときも同じで、変数を変え、デプロイし、確認リンクを開きます。

**全関数のログの保持期間は1か月です。** `amplify/shared/logging.ts` の定数1つで決まります。

## アップグレード

```sh
git remote add upstream https://github.com/heavymoons/alayashiki.git   # upstream が無い場合だけ
git fetch upstream
git merge upstream/main        # あるいはタグ
git push                       # Amplify がビルドします
pnpm hook:install              # hook はコピーなので、これで更新します
```

merge は常に fast-forward です。owner 固有の値はリポジトリで track せず、設定はデプロイ時の変数・
インフラ設定・管理 UI にあります。bootstrap は再実行されないので、アップグレードで2人目の admin が
生まれることはありません。

**`pnpm hook:install` は、hook を使うすべての端末で実行してください**（deploy する端末だけではありません）。
hook を `~/.claude` と `~/.codex/hooks` へコピーするので、`git pull` は届きません。インストールした
バージョンと置き換えたバージョンを表示し、再実行しても安全です。

**古い hook は壊れません。** バージョン4は `list_pages`、`pages_linking`、`get_updates` を呼びます。
バージョン3以前は `orient`、`find_context`、古い `get_updates` を呼び続け、「… could not be read」を
出してセッションを続けます。インストールし直せばこの表示は消えます。

**新しい seed のページが入るのは、それより後に seed した workspace だけです**
（[#169](https://github.com/heavymoons/alayashiki/issues/169)）。アップグレードで `Home` や既存の
ページが書き換わることはありません。`目次の育て方`（`Home` を短い目次に保ち、その下に索引ページを育てる
手順）ができる前に始めた workspace には入りません。取り入れるなら、手で、またはエージェントに頼んで:

1. `目次の育て方` という document を `amplify/shared/seeds/toc-guide.ts` の本文で作る（英語なら
   `Growing the contents` を `amplify/shared/seeds/en/toc-guide.ts` から）。自由に書き換えてかまいません。
2. `Home` を読み、そこへの1行を足す。読んだ版に対して書きます。

これに依存するものはありません。一緒に変えた `Template:主題`（出典、確かめた日、確認済みかどうかの欄）
も、取り入れるかは任意です。

### ページのモデルへのアップグレード

MCP のツールがページに移る版（#127）から、**オブジェクトのモデルのデータは MCP から見えなくなります。**
それより前の note、task、finding、作業ログ、ファイルはテーブルと Web の画面に残りますが、エージェントに
見えるのはページだけです。**旧データを変換する仕組みはありません。** 要るものは読んで、ページとして
書き直してください。

- **次の版で旧画面と旧の操作を外します**（[#159](https://github.com/heavymoons/alayashiki/issues/159)）。
  `/notes`、`/tasks`、`/files`、`/search`、`/guides`、API のオブジェクトのフィールド、`artifacts` と
  `backfill-blobs` の関数、sweep の旧バイト列とタスクのパスです。**その版を越える前に、要るものを
  画面で読んでおいてください。** テーブルとその行は次の版まで残ります。
- **その次の版で旧テーブルを消します。取り消せません。** 13 の model——`Object`、`ObjectRevision`、
  `TaskFacet`、`FileFacet`、`Artifact`、`ObjectBlob`、`ObjectTag`、`FindingCurrent`、`TagPair`、
  `TagStat`、`BackfillState`、`SweepCursor`、`CleanupJob`——をスキーマから外し、テーブルを行ごと
  消します。削除保護も point-in-time recovery も export もありません。**デプロイする前に、要るものを
  取り出してください。** 残りの14のテーブルには触れません。
- どちらの版でも、バケットと `committed/`、`content/`、`pending/`、`ephemeral/` の下のバイト列は、
  誰かが消すまで残ります。

**エージェントが読む場所の旧ツール名を書き換えてください。** `find_context`、`record_finding`、
`capture` などを呼べと書いた `CLAUDE.md` や `AGENTS.md` は、エージェントを「unknown tool」へ送ります。
`pnpm docs:agents` が書く今のブロックを古いブロックの上に貼り直し、手書きの指示も直してください。

## 撤去する

Amplify コンソールでアプリを削除します。バックエンドのスタックと、その中のすべて——workspace、履歴、
アカウント——が消えます。**取り消せません。**

**先に export してください。** `export-workspace` が workspace 全体をバケットへ書き出します。削除した
ものを含むすべてのページ、その版の履歴とスレッドの全部、名前、issue の採番です。`aws s3 sync` で
archive を自分のディスクへ持ち帰り、`pnpm export:verify` でオフラインのまま検証できます。archive は
`import-workspace` で新しい deployment に読み戻せますが、**その deployment の種ページを置く
（`seedPages`）前に**行ってください。種ページを置いた deployment は import を拒みます。

ページのファイルは中身ごと移ります（アップロードされなかったものを除きます）。中身がバケットから無くなった
ファイルがあると、名前を挙げて export を止めます。`acceptMissingFiles` を渡せば終わりますが、そのときは
`pnpm export:verify` が archive に欠けがあると報告し、`3` で終わります。メンバーと API key は移りません。
手順は [DEVELOPMENT.ja.md](DEVELOPMENT.ja.md#workspace-を持ち出して持ち帰る) にあります。

**wiki 以前の archive（形式の版 1）は読み戻せません。** 今の deployment は理由を添えて拒みます。その
複製が欲しいなら、上げる前に今の exporter で取っておいてください。

**archive はアプリのバケットに書かれるので、アプリを削除する前に export してください。** バケットは
アプリを削除しても残り、`exports/` の archive、`files/` のページのファイル、wiki 以前のバイト列と長い
本文も残ります。行は消えるので取り消しにはなりません。防げるのは、アプリと一緒に archive まで消えることだけ
です。バケットは空にして削除するまでストレージ料金がかかり、同じアプリとブランチを作り直すとその名前を
要求されることがあるので、先に名前を変えるか削除してください。

sandbox の削除は `pnpm sandbox:delete` です（[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md)）。
