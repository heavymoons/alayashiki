# コントリビューション

[English](CONTRIBUTING.md) · **日本語**

alayashiki は Technical Preview 段階の個人プロジェクトです。いま一番助かるのは、使ってみた人からの
フィードバックです。

## フィードバックと不具合の報告

[issue](https://github.com/heavymoons/alayashiki/issues/new/choose) を作成してください。次のことが
書かれていると対応しやすくなります。

- **Web UI：** PC かスマートフォンか、たどった画面と押した項目。
- **MCP：** 使ったクライアント（Codex、Claude Code など）と、AI への依頼文。
- **期待した動き**と**実際の動き**を一言ずつ。

issue は公開されます。API キー、トークン、パスワード、自分の環境の URL、AWS アカウントの識別子、
Wiki の非公開にしたい内容は書かないでください。

セキュリティ上の問題は issue に書かず、[SECURITY.md](SECURITY.md) の非公開の窓口へ報告してください。

## コードの変更

- 小さな修正を超える変更は、先に issue を作成し、方向性を確認してから着手してください。
- 開発環境とチェックの手順は [DEVELOPMENT.ja.md](DEVELOPMENT.ja.md) にあります。pull request を
  出す前に `pnpm lint` と `pnpm test` を実行してください。
- フォークからの pull request のチェックは、メンテナーが承認してから実行されます。
- pull request は時間のあるときに確認します。プロジェクトの方向に合わないものは取り込まないことが
  あります。コードは MIT ライセンスなので、必要な機能を自分のフォークに足すこともできます。

コントリビューションは、このリポジトリの [MIT License](LICENSE) のもとで受け付けます。
