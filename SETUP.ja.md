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

## デプロイ — まだ実装されていません

[Distribution](https://github.com/heavymoons/alayashiki/wiki/Distribution) に記録された想定フロー:

1. このリポジトリの private なコピーを作って clone する
2. deploy コマンドを実行する — pre-flight、IAM service role、Amplify app と branch、初回リリース、
   そしてデプロイが実際に応答することの検証
3. Web UI にサインインし、API key を発行して、MCP クライアントを向ける

いずれも [#1](https://github.com/heavymoons/alayashiki/issues/1) のセクション5で追跡しています。

## workspace を取得する（最初の登録）

デプロイしたサイトを開いて登録します。**最初に登録したアカウントがこの workspace の admin になり、
それ以降は誰も自動確認されません。** これは検査ではなく条件付き書き込みなので、同時に来た2件の
「最初の登録」が両方勝つことはありません。途中で失敗した場合、予約は5分で失効し、次の登録が通常どおり
取得します。リセット操作は不要です。

パスワードは6文字以上で、他に要件はありません（文字種の指定なし）。6 という下限は Cognito 側の
制約で、こちらの選択ではありません。攻撃者に効くのは長さであり、文字種要件は短い単語の予測可能な
置換とメモ書きを生みがちです。

**サインインできたらパスキーを追加してください。** パスキーはこのサイトのドメインに束縛されるので、
複製しても他所では何の価値もありません。以降のサインインはパスワードを使わなくなります。Cognito は
パスキー登録に認証済みセッションを要求するため、順序は「パスワードで登録 → パスキーを追加 → 以降は
パスキー」になります。

登録により、1回の transaction で workspace・`admin` としての自分の `Member` 行・root ディレクトリ
（`Object`、最初の `ObjectRevision`、`FileFacet`）が作られます。

## 2人目以降を受け入れる

最初の1人以外も同じ画面から登録し、「承認待ち」と表示されます。admin が承認するまで**サインイン
できません**。トークンを一切受け取らないので、認可ルールの不備で素通りする経路が存在しません。
メールは送られず、入力する確認コードもありません。承認は workspace の内側で行います。

承認用の管理画面はまだ実装されていません（[#1](https://github.com/heavymoons/alayashiki/issues/1)
セクション4）。それまでは admin が AWS CLI から承認します。

```sh
POOL_ID=$(aws cognito-idp list-user-pools --max-results 60 \
  --query "UserPools[?starts_with(Name, 'amplify')].Id" --output text)

aws cognito-idp admin-confirm-sign-up --user-pool-id "$POOL_ID" --username teammate@example.com
```

承認によって、その人の `Member` 行が `member` として作られます。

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

## アップグレード — まだ実装されていません

アップグレードは `git pull upstream <tag>` と push になり、常に fast-forward です。owner 固有の値は
リポジトリで一切 track しないため、upstream の変更と衝突する自分の変更が存在しません。設定は
デプロイ時引数・インフラ設定・管理 UI にあり、tracked ファイルには置きません。

**bootstrap は再実行されません。** 完了済みの予約は claim 条件のどちらの枝にも一致しないため、
アップグレードで2人目の admin が生まれることはありません。

## 撤去する

teardown コマンドは [#1](https://github.com/heavymoons/alayashiki/issues/1) のセクション5に含まれ、
まだ実装されていません。sandbox の削除は `pnpm sandbox:delete` です
（[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md)）。
