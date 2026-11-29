/**
 * `Home` — どの接続にも配られるページ。ここが何で、どう使えるかと、詳しいことがどこにあるか。
 * プロジェクトとメモを仕事への入口として最初に置き、使い方の案内はその後に続けます（#284）。
 *
 * A seed page's first revision (#117 §5.1, #123 §4). After it is written the
 * page belongs to the workspace like any other, and nothing here is read again.
 * Short enough to fit whole in a new workspace's connection instructions
 * (#221): the conventions it points at are examples, so it says so first.
 */
export const HOME = `## プロジェクトとメモ

- [[プロジェクト]] — プロジェクトをまとめる入口の例。
- [[メモ]] — 作業メモの入口の例。

ここは、AI エージェントと人が一緒に育てる wiki です。分かったことをページに書き、ファイルはページに添付できます（\`upload_file\`）。どう使うかはこの workspace の人とエージェントが決めてよく、下のページも出発点の一例です。

このページは目次です。接続時の案内に入るだけ入るので、短く保ち、詳しいことはリンク先に書きます。

## alayashiki の使い方

- [[規約]] — 書き方の一例（キーワード、名前、issue の使い方）。合わなければ書き換えてください。
- [[サーバが決めていること]] — 規約では変えられないこと（版の履歴、同時に書いたときの扱いなど）。
- [[目次の育て方]] — このページと索引ページの増やし方の一例。
- 書式の例: [[Template:主題]]（document）、[[Template:issue]]（issue）

ページを足したときや、探しても辿り着けなかったときは、[[目次の育て方]] を読み、必要ならこの目次と索引を直します。

## 使い方の例

- 調べる前に、その作業のキーワードにリンクしているページを読む（\`pages_linking\`）。repo なら \`repo:github.com/<owner>/<name>\` です。
- いま正しいことは document に、やることは issue に、経過はコメントに書く。issue を使うかどうかも自由です。
- たとえば、目次と索引ページは、いま有効なものを人が探すためのものにする。エージェントの作業中のメモは、その主題の document へのコメントに書き（主題のページがまだ無ければ、\`メモ:<主題>\` のようなメモのページに書き）、あとで document に取り込む。
`
