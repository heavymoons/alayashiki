# alayashiki

阿頼耶識 — your serverless backend for AI agents.

Alayashiki は、owner が自分の AWS アカウントへデプロイして使う workspace です。メモ・タスク・
ファイルツリーを、Web UI と AI エージェントの双方が読み書きします（エージェントは remote MCP
経由）。公開面はありません。全ページがログイン必須で、workspace に存在する唯一の境界は
メンバーシップです。

## ドキュメント

設計は [Wiki](https://github.com/heavymoons/alayashiki/wiki) にあります。
[Requirements](https://github.com/heavymoons/alayashiki/wiki/Requirements)
（[日本語](https://github.com/heavymoons/alayashiki/wiki/Requirements.ja)）から読み始めてください。
ページ間で矛盾する場合は Requirements が優先します。進行中の作業は
[Issues](https://github.com/heavymoons/alayashiki/issues) で追跡しています。

**このリポジトリに同梱するドキュメントは英語を正本とし、`.ja.md` を対で置きます**（Wiki と同じ
規約です）。両者は常に同じ内容を保ちます。片方だけの変更は未完了とみなします。このファイルの
対応版は [README.md](README.md) です。

## 現状

最初の vertical slice（[#1](https://github.com/heavymoons/alayashiki/issues/1)）を実装中です。
データモデルの判断は [#3](https://github.com/heavymoons/alayashiki/issues/3) で承認済み、配布方式
（[#2](https://github.com/heavymoons/alayashiki/issues/2)）は未確定ですが、これがブロックするのは
deploy スクリプトのみです。

ここまでの実装: Amplify Gen 2 の backend 定義 — 第一slice のスキーマ全体（主識別子と secondary
index を含む）と、workspace をブートストラップする sign-up トリガー。

## 構成

```text
amplify/
  auth/          Cognito と、bootstrap を予約・確定する2つのトリガー
  data/          第一slice のスキーマ: 11 model とその index。生成operationは持たない
  shared/        index キーの生成関数とデプロイ定数。全 Lambda が共有する
src/app/         Web UI（static export）。ブラウザが持つのは Cognito トークンだけで、AWS credentials は持たない
```

## 開発

自分の AWS アカウントで動かす手順は [SETUP.ja.md](SETUP.ja.md)、エージェントを接続する手順は
[docs/connecting-agents.ja.md](docs/connecting-agents.ja.md)、Alayashiki 自体を開発する手順は
[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) にあります。

```sh
pnpm install
pnpm test     # ユニットテスト
pnpm lint     # eslint と tsc --noEmit
pnpm build    # static export
pnpm sandbox  # 自分の AWS アカウント上の Amplify sandbox
```

`amplify_outputs.json` はデプロイ出力であり track しません。owner 固有の値はすべて同様です。
これがアップグレードを常に fast-forward に保ちます。
