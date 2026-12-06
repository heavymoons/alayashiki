/**
 * `目次の育て方` — Home を目次に保ち、索引ページをツリー状に育て、ときどき構造を見直す手順（#169）。
 *
 * A seed page's first revision. After it is written the page belongs to the
 * workspace like any other, and nothing here is read again. Only a deployment
 * seeded after it existed gets it: seeding never writes into a workspace that
 * has finished seeding, and never over a page somebody already has.
 *
 * The shape follows what the sources in #169 suggest, as guidance rather than a
 * guarantee: a small always-delivered layer that only points onward (context
 * engineering), records consolidated into one page per subject and the index
 * repaired as it is used (agent memory), links between related subjects
 * (A-MEM), and a shallow structure built around what people come to do,
 * reviewed as it is used (SharePoint information architecture). The numbers in
 * it are rules of thumb, said as such, because fixed write rules did worse
 * than guidance about the purpose.
 *
 * Its "作業メモ" section (#270) keeps working notes out of the contents
 * without losing them: a project's research, meeting notes and work notes
 * under the project from the start (or as comments where the subject has a
 * document), a `メモ` page for a record that belongs to no project (#332),
 * folded in at review, moved rather than deleted. One way among others, said
 * as such, since how a workspace takes notes is its own to decide.
 */
export const TOC_GUIDE = `Home をこの workspace の目次に保ち、ページが増えるのに合わせて索引ページを育て、ときどき使われ方に合わせて構造を見直すための手順です。ここに書くのは一例で、合わなければこのページを書き換えてかまいません。数字はどれも目安です。

## 形

- **Home → 索引ページ → 主題の document** は一例です。プロジェクトの名前に \`/\` を使って必要な深さに分けることもできます。
  - なぜ: Home は接続のたびに案内に入るので、短いほど速く、誤りも広がりにくい。段が深いと、辿る回数が増えます。
- **索引ページ**のタイトルは \`索引:<分野>\` にします。本文は、1行に1つ \`[[主題]] — 何が書いてあるか\` を並べます。分野は、ここへ来る人が何をしに来るかで分けます。
- **分類は必要に応じて作ります。** 索引ページを同じ分野の document が3つほどになってから作るのも一例です。それまでは、Home の目次に直接1行足すか、キーワードで引ければ十分です。
  - 初期の入口以外は、必要になってから増やすと迷いにくくなります。
- **主題のページどうしは「関連」でつなぎます。** 索引のツリーとは別に、関係のある主題へ \`[[...]]\` を張ります。
  - なぜ: いくつものページにまたがる問いは、横のリンクで辿れると速く答えられます。
- 作業の記録や作業中のメモは、索引に入れなくてかまいません。キーワード（\`pages_linking\`）で引ければ足ります。置き場所は、下の「作業メモ」に書きます。

## ページを足すとき

1. 同じ主題のページがないか探します（タイトルの前方一致、\`pages_linking\`）。あれば、新しく作らずにそれを書き換えます。
2. document を作ります（[[Template:主題]]）。出典と確かめた日を添え、まだ確かめていないことは、そうと書きます。今の状態（設定値や件数など）は書き写さず、確かめ方を書きます。
3. 合う索引ページがあれば、そこに1行足します。無ければ、上の目安で索引ページを作り、Home の目次に1行足します。
4. 関係のある主題のページに、「関連」の1行を足します。

## 作業メモ

荒いメモを、なくさずに目次の外に置く一例です。この workspace の進め方に合わせて変えてください。

- **プロジェクトの調査、議事録、作業メモは、最初からそのプロジェクトの配下に置きます。** タイトルは \`プロジェクト/<名前>/調査メモ\` のようにします。主題の document が既にあれば、経過やまだ確かでない分かったことは、そのコメント（\`comment_on_page\`）にしてもかまいません。その document を読む人の目に入ります。
- **メモのページは、プロジェクトに属さない記録に使います。** タイトルは \`メモ:<主題>\` や \`メモ/主題\` など自由に決め、本文で何についての記録かのキーワードにリンクします。必要ならメモの入口から辿れます。そのキーワード（\`pages_linking\`）でも引けます。
  - なぜ: Home と索引は、いま有効なものを人が探す場所で、メモが並ぶと埋もれます。
- **見直しのときに取り込みます。** 本文を更新してからコメントがたまったとき（\`survey_wiki\` の \`pagesPastBody\`）もそうします。確かになったことを document の本文に書き、同じ編集で、もとになったコメントを隠します（\`write_page\` の \`resolvesComments\`）。後から読む人にも役立つメモは、索引にリンクを足します。要点を別のページに移して役目を終えたメモは、履歴が残るよう inactive にします。
- **古いものにも辿り着けます。** 隠したコメントと前の版は履歴（\`page_history\`）に残り、inactive のページもタイトルとキーワードで引けます。

## 見直すとき

使っていて、次のどれかに気づいたら見直します。

- 探したのに辿り着けなかった（あとで、あるページだと分かった）
- 同じ主題のページが2つある
- 書いてあることが、今と合わなくなっていた
- Home の目次が10行を超えた、または Home が接続時の案内に収まらなくなった（案内の末尾に、表示されなかった節が出ます）
- 1つの索引ページが30行を超えた
- 新しいページを、どの索引に入れればよいか決められなかった

手がかりになる一覧:

- \`list_keywords\` の \`wanted\`: 同じタイトルの document がまだ無いキーワード。**全部がリンク切れではありません。** \`repo:\`、\`url:\`、\`project:\`、\`topic:\` のような接頭辞の付いたキーワードは、検索のためのもので、ページが無いのが普通です。ページのタイトルのつもりで書かれたものだけを見て、それぞれ、ページを書く、既にあるタイトルへリンクを直す、検索用なら接頭辞を付ける、のどれかにします。
- \`list_pages\` の \`ancient\`（長く誰も触っていない）と \`longest\`（大きい）。

## 見直しの決まり

- **動かし、消しません。** 索引の行を移す、索引を分ける、まとめる。ページそのものは消しません。
- **改名したら、古い名前を残します。** 古いタイトルのページを、本文が \`→ [[新しい名前]]\` だけのリダイレクトにします。リンクは追従しないので、\`pages_linking\` で古い名前にリンクしているページを見て、必要なら直します。
- **2つを1つにまとめるときは、片方を残し、もう片方をリダイレクトにして inactive にします。** どちらの履歴も残ります。
- **直すのは目次と索引の行、それと「関連」の行です。** ほかの人が書いた文章は、見直しのついでに書き換えません。中身に問題があれば、コメントで知らせます。
- **読んだ版に対して書きます。** \`read_page\` の \`currentRevisionId\` を \`expectedRevisionId\` に渡し、拒否されたら読み直して、相手の変更を残したうえで書き直します。
- **1つの変更で、1つのことを動かします。** 何をなぜ動かしたかを、要約（\`write_page\` の \`comment\`）に残します。

## 効いているかを確かめる

見直しのたびに、次を測ってこのページにコメントで残し、前回と比べます。取り入れる前に一度測って、基準にします。

1. よくある質問を2〜3個、新しいセッションで Home から辿り、根拠のページに着くまでのツールの呼び出し回数と、着けなかった数
2. \`list_keywords\` の \`wanted\` のうち、ページのタイトルのつもりで書かれたものの件数（接頭辞の付いた検索用のキーワードは数えない）
3. 最近の主題の document を10件ほど選び、どの索引からもリンクされていないものの数（タイトルで \`pages_linking\` を呼んで確かめる）
4. 同じ主題のページの組の数
5. \`ancient\` の上位で、今と合わなくなっていたものの数
6. Home のバイト数

効いていなければ、このページの手順のほうを書き換えます。
`
