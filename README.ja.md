# alayashiki

阿頼耶識 — your serverless backend for AI agents.

alayashiki は、owner が自分の AWS アカウントへデプロイして使う workspace です。document と issue
からなる wiki を、コメントと履歴ごと、Web UI と AI エージェントの双方が読み書きします（エージェントは
remote MCP 経由）。公開面はありません。全ページがログイン必須で、workspace に存在する唯一の境界は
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

デプロイ済みで、実際に使っています。workspace は wiki です（[#117](https://github.com/heavymoons/alayashiki/issues/117)）。
document か issue のページを `[[keyword]]` でつなぎ、それぞれに版の履歴とコメントのスレッドがあります。
それに sign-up のブートストラップ、Web UI、エージェントが繋ぐ MCP。wiki の前にあったノート・タスク・
ファイルツリーは、Web UI と API から外しました（[#159](https://github.com/heavymoons/alayashiki/issues/159)）。
そのテーブルは、データを移し終えるまでスキーマに残っています。

**動かし方は決まっています**（[#2](https://github.com/heavymoons/alayashiki/issues/2)）。自分のアカウントに
このリポジトリの写しを置き、Amplify にそれを指させる。**インストーラはありませんし、作る予定もありません**
——[SETUP.ja.md](SETUP.ja.md) がその全部です。

## 構成

```text
amplify/
  auth/          Cognito と、bootstrap を予約・確定する2つのトリガー
  data/          スキーマ: 27 model とその index。生成operationは持たない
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

## 開発

自分の AWS アカウントで動かす手順は [SETUP.ja.md](SETUP.ja.md)、エージェントを接続する手順は
[docs/connecting-agents.ja.md](docs/connecting-agents.ja.md)、alayashiki 自体を開発する手順は
[DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) にあります。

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
