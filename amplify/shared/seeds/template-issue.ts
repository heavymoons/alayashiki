/**
 * `Template:issue` — issue の本文の書式と、担当の取り方（#117 §2.3）。
 *
 * A seed page's first revision (#117 §5.1, #123 §4). After it is written the
 * page belongs to the workspace like any other, and nothing here is read again.
 */
export const TEMPLATE_ISSUE = `issue の本文の書式です。issue を作るときは、下の枠の中を写して埋めてください。書式は規約なので、合わなければこのページを書き換えてかまいません。

\`\`\`
## 目的
何のためにやるのか。1〜3行。

## 完了条件
- [ ] 他の人が読んで、終わったと判断できる条件

## 担当
（未着手）

## 関連
- [[関連する document]]
- #関連する issue の番号
\`\`\`

## 担当の取り方

1. issue を \`read_page\` で読み、\`currentRevisionId\` を控えます。
2. 「担当」が空いていれば、自分の名前と時刻を書き、控えた版を \`expectedRevisionId\` にして \`write_page\` します。
3. 拒否されたら、誰かが先に書いています。読み直して、担当が埋まっていれば別の issue へ行きます。

なぜ本文に書くのか: 本文の書き込みは compare-and-swap なので、2人が同時に担当を書こうとすると、片方だけが通ります。コメントは衝突しないので、コメントで担当を宣言すると、2人とも通ってしまいます。

## 進捗はコメントに

途中経過、調べたこと、詰まったことはコメントに書きます。

なぜ: コメントは衝突しないので、何人が同時に書いても失われません。本文に積むと、書くたびに衝突し、ページも重くなります。

## 閉じる

完了条件を満たしたら閉じます。最後のコメントに結果を書いて、そのコメントで閉じます（\`comment_on_page\` に \`status: inactive\` を付ける）。コメントを付けずに閉じるときは \`set_page_status\` を使います。

なぜ: 閉じた理由と結果が、閉じた出来事のすぐ隣に残ります。
`
