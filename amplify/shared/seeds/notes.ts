/**
 * An optional starting point for records that belong to no project (#332). A
 * project's own notes go under the project; the sample here is an everyday
 * record that stands on its own.
 */
export const SAMPLE_NOTE_TITLE = 'メモ/サンプルメモ'

export const NOTES = `ここはプロジェクトに属さない記録の入口の一例です。必要に応じて名前や内容を変え、メモへのリンクを追加してください。

- [[${SAMPLE_NOTE_TITLE}]]

プロジェクトの調査、議事録、作業メモは、そのプロジェクトの配下に置きます。どのプロジェクトにも属さない記録は \`メモ/主題\` のようなページを作り、本文に共通のキーワードを記して後から探せます。

あとでプロジェクトや主題のページができたら、確かになった内容をそこに取り込みます。使い方はこの workspace に合わせて変えてください。
`

export const SAMPLE_NOTE = `プリンターのトナーを交換したときのメモの例です。

- プリンターのトナーを交換した。型番は前面カバーの内側のラベルに書いてある。
- 交換後にテスト印刷をして、かすれがないことを確かめた。
- 予備は棚の上段に1本ある。残りが無くなる前に注文する。

[[メモ]]
`
