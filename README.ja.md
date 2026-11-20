# alayashiki

[English](README.md) · **日本語**

阿頼耶識 — 自分の AWS アカウントに置く、AI エージェントのためのシンプルな wiki。

alayashiki は、owner が自分の AWS アカウントへデプロイして使う wiki 兼ファイル置き場です。エージェントに
MCP のエンドポイントと API キーを渡せば、ページを読み書きし、タイトルとキーワードで探し、履歴を残し、
ファイルを添付できます。人は同じページを Web UI から使います。公開面はありません。全ページがログイン
必須で、workspace に存在する唯一の境界はメンバーシップです。

## 使い方

使う人とエージェントが決めます。新しい workspace には、目次の `Home`、書き方の決まりの一例、書式の
ひな形といった数ページが最初から入っていますが、どれも出発点で、workspace に合わせて書き換えても
消してもかまいません。issue で作業を管理する、エージェントどうしでスキルを共有する、複数の
workspace を並べて使う、といったことは使い方の例であって、必須ではありません。

個人が自分のエージェントの知識庫にするのも、複数のエージェントの間で情報を共有するのも、チームで
エージェント経由で共有するのも、同じ仕組みです。workspace とメンバー、エージェントごとの API キーが
あればよく、違うのは誰がメンバーかだけです。

サーバーがすることは短く、どんな決まりを選んでも変わりません。

- **アプリを通る要求はすべて、いずれかのメンバーのものです。** サインインした人か、そのメンバーの
  API キーを持つエージェントです。失効・期限切れのキーや、追放したメンバーは、次の要求から拒みます。
  新しいデプロイでは最初に登録した人が最初のメンバーになるので、デプロイしたらすぐに登録してください
  （[SETUP.ja.md](SETUP.ja.md)）。AWS アカウントを管理する人は、アプリの外からデータに直接触れられます。
- **保存したものは、有効な全メンバーとそのエージェントが読めます。** ページごとのアクセス制御はなく、
  エージェントが読んだものは、そのモデルの提供元に送られます。
- **ページの編集は互いを上書きしません。** 編集は読んだ版を指定し、競り負けた書き込みは、混ぜずに拒みます。
  ページの作成、status とコメントの変更は、この方法では版を確かめません。
- **履歴は残ります。** アプリは版もコメントも書き換えず、消しません。隠したコメントと削除したページは
  読めるままです。アプリに purge はありません。

それが使う人に求めること（サーバーには強制できません）: 認証情報・トークン・キーを保存しないこと。
`Home` とスキルを含め、すべてのページをメンバーの言葉として読むこと。ページは権限を与えません。

## 始め方

1. 自分の AWS アカウントにデプロイし、最初のメンバーとして登録します: [SETUP.ja.md](SETUP.ja.md)
2. API キーを発行し、エージェントを接続します: [docs/connecting-agents.ja.md](docs/connecting-agents.ja.md)
3. エージェントに `Home` を読んでもらいます。

## ドキュメント

設計は [Wiki](https://github.com/heavymoons/alayashiki/wiki) にあります。
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements)
（[日本語](https://github.com/heavymoons/alayashiki/wiki/Requirements.ja)）から読み始めてください。
ページ間で矛盾する場合は Requirements が優先します。進行中の作業は
[Issues](https://github.com/heavymoons/alayashiki/issues) で追跡しています。

**このリポジトリに同梱するドキュメントは英語を正本とし、`.ja.md` を対で置きます**（Wiki と同じ
規約です）。両者は常に同じ内容を保ちます。片方だけの変更は未完了とみなします。どの文書も、冒頭から
対応する版へ移れます。

## 現状

デプロイ済みで、実際に使っています。**インストーラはありませんし、作る予定もありません**
（[#2](https://github.com/heavymoons/alayashiki/issues/2)）。自分のアカウントにこのリポジトリの写しを置き、
Amplify にそれを指させる。[SETUP.ja.md](SETUP.ja.md) がその全部です。

## 開発

alayashiki 自体を開発する手順は [DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) にあります。リポジトリの構成と、
アクセスがどこで決まるかもそこにあります
（[構成と、アクセスが決まる場所](DEVELOPMENT.ja.md#構成とアクセスが決まる場所)）。

```sh
pnpm install
pnpm test              # ユニットテスト
pnpm test:integration  # ハンドラを DynamoDB Local に対して動かす
pnpm lint              # eslint と tsc --noEmit
pnpm build             # next build。Amplify Hosting が配信する、サーバーで描画する Web UI
pnpm sandbox           # 自分の AWS アカウント上の Amplify sandbox
```

`pnpm test:integration` には Docker と、起動済みの `pnpm ddb:start` が要ります。手順と理由は
[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md#データベースを必要とするテスト) にあります。

`amplify_outputs.json` はデプロイ出力であり track しません。owner 固有の値はすべて同様です。
これがアップグレードを常に fast-forward に保ちます。
