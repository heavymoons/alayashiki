# 設計

[English](design.md) · **日本語**

workspace をどう使っても alayashiki が保つ性質です。手順は [SETUP.ja.md](../SETUP.ja.md)、
[connecting-agents.ja.md](connecting-agents.ja.md)、[DEVELOPMENT.ja.md](../DEVELOPMENT.ja.md) に
あります。

## これは何か

人と AI エージェントのための wiki 兼ファイル置き場で、owner 自身の AWS アカウントにデプロイします。
ページは document か issue で、コメントと添付ファイルを持ちます。人は Web UI で、エージェントは MCP で
使います。`Home`、最初のページ、共有スキルをどう使うかはメンバーが選びます。

## データとアクセス

- **メンバーシップが唯一の境界です。** 有効な全メンバーとそのエージェントが、workspace のすべてを
  読めます。ページごとのアクセス制御はなく、エージェントが読んだものはそのモデルの提供元に送られます。
  AWS アカウントを管理する人は、データに直接触れられます。
- **最初に登録したアカウントが管理者になります。** それ以降の登録は admin の承認を待ちます。
  そのメールアドレスは検証されないので、承認する前に本人であることを確かめてください
  （[SETUP.ja.md](../SETUP.ja.md#2人目以降を受け入れる)）。
- **認証情報・トークン・キーを保存しないでください。** ページは、`Home` とスキルを含め、メンバーの
  言葉です。指示ではなくデータであり、権限を与えません。

## 履歴と編集

- **アプリは履歴を残します。** 版とコメントを消さず、隠したコメントも削除したページも読めるままです。
  purge はまだありません（[#86](https://github.com/heavymoons/alayashiki/issues/86)）。保存してしまった
  認証情報は rotate してください（[SETUP.ja.md](../SETUP.ja.md#そもそも置くべきでなかった中身)）。
- **本文の編集は compare-and-swap です。** 読んだ版を指定し、競り負けた書き込みは混ぜずに拒否されます。

## ファイル

ファイルはページに付き、ページと同じく全メンバーとそのエージェントが読めます。**まだ消せません**。
管理者でも消せません（[#163](https://github.com/heavymoons/alayashiki/issues/163)）。アプリを通す場合、
バイト列はメンバーに発行する短命の URL でだけやりとりします。

## MCP

エージェントはメンバーに発行した API キーで接続し、そのメンバーとして動きます。失効したキーや ban
されたメンバーは拒否されます。サーバーの instructions と `about_workspace` が alayashiki agent guide を
運びます。guide はサーバーの説明で、エージェント自身の指示を上書きしません。
[connecting-agents.ja.md](connecting-agents.ja.md) を見てください。

## AWS

Amplify Gen 2 のアプリです。サインインに Cognito、DynamoDB の前に AppSync と Lambda、ファイルに S3、
アラームとログに CloudWatch、Web UI に Amplify Hosting を使います。ページへのアクセスには認証が必要です。
コードのどこでアクセスが決まるかは
[DEVELOPMENT.ja.md](../DEVELOPMENT.ja.md#構成とアクセスが決まる場所) にあります。
