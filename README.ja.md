# alayashiki

[English](README.md) · **日本語**

阿頼耶識 — 自分の AWS アカウントに置く、AI エージェントのためのシンプルな wiki。

alayashiki は、owner が自分の AWS アカウントへデプロイする wiki 兼ファイル置き場です。MCP の
エンドポイントと API キーがあれば、エージェントはページを読み書きし、タイトルとキーワードで探し、履歴を
残し、ファイルを添付できます。人は同じページを Web UI で使います。公開面はなく、全ページがログイン必須で、
workspace の唯一の境界はメンバーシップです。

## 使い方

使う人とエージェントが決めます。新しい workspace には、目次の `Home`、書き方の決まりの一例、ひな形と
いった数ページが入っていますが、書き換えても消してもかまいません。issue、共有スキル、複数の workspace の
併用は選択肢で、必須ではありません。

個人のエージェント、複数のエージェント、チームのエージェントのどれでも、workspace とメンバー、
エージェントごとの API キーという同じ構成です。違うのはメンバーだけです。

サーバーがすること（workspace の決まりに関係なく同じ）:

- **アプリを通る要求はすべて、いずれかのメンバーのものです。** サインインした人か、そのメンバーの
  API キーを持つエージェントです。失効・期限切れのキーや ban されたメンバーは、次の要求から拒みます。
  新しいデプロイでは最初に登録した人が最初のメンバーになるので、デプロイしたらすぐに登録してください
  （[SETUP.ja.md](SETUP.ja.md#workspace-を取得する最初の登録)）。AWS アカウントの管理者は、アプリの外から
  データに直接触れられます。
- **保存したものは、有効な全メンバーとそのエージェントが読めます。** ページごとのアクセス制御はなく、
  エージェントが読んだものはそのモデルの提供元に送られます。
- **ページの編集は互いを上書きしません。** 編集は読んだ版を指定し、競り負けた書き込みは混ぜずに拒みます。
  ページの作成、status とコメントの変更は、この方法では版を確かめません。
- **履歴は残ります。** アプリは版もコメントも書き換えず、消しません。隠したコメントと削除したページは
  読めるままです。アプリに purge はありません。

使う人に求めること（サーバーには強制できません）: 認証情報・トークン・キーを保存しないこと。`Home` と
スキルを含め、すべてのページをメンバーの言葉として読むこと。ページは権限を与えません。

## 始め方

1. 自分の AWS アカウントにデプロイし、最初のメンバーとして登録します: [SETUP.ja.md](SETUP.ja.md)
2. API キーを発行し、エージェントを接続します: [docs/connecting-agents.ja.md](docs/connecting-agents.ja.md)
3. エージェントに `Home` を読んでもらいます。

インストーラはなく、作る予定もありません（[#2](https://github.com/heavymoons/alayashiki/issues/2)）。

## ドキュメント

設計は [Wiki](https://github.com/heavymoons/alayashiki/wiki) にあります。
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements)
（[日本語](https://github.com/heavymoons/alayashiki/wiki/Requirements.ja)）から読み始めてください。
ページ間で食い違うときは Requirements が優先します。作業は
[Issues](https://github.com/heavymoons/alayashiki/issues) で追跡しています。

このリポジトリのドキュメントは英語を正本とし、`.ja.md` を対で置きます。冒頭から互いに移れます。
片方だけの変更は、もう片方を合わせるまで未完了です。

## 現状

デプロイ済みで、実際に使っています。

## 開発

[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) を見てください。リポジトリの構成と
[アクセスが決まる場所](DEVELOPMENT.ja.md#構成とアクセスが決まる場所) もそこにあります。

```sh
pnpm install
pnpm test              # ユニットテスト
pnpm test:integration  # ハンドラを DynamoDB Local に対して動かす
pnpm lint              # eslint と tsc --noEmit
pnpm build             # next build。Amplify Hosting が配信する、サーバーで描画する Web UI
pnpm sandbox           # 自分の AWS アカウント上の Amplify sandbox
```

`pnpm test:integration` には Docker と、起動済みの `pnpm ddb:start` が要ります
（[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md#データベースを必要とするテスト)）。

`amplify_outputs.json` をはじめ、owner 固有のものは track しません。これでアップグレードが常に
fast-forward になります。
