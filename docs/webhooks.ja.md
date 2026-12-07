# Webhook

[English](webhooks.md)

ページ、コメント、ファイルが変わったとき、alayashiki は登録した送信先へ署名付きの HTTPS `POST` を送れます。外部の
システムは、ワークスペースの外にいたまま、ポーリングせずに変化へ反応できます。Webhook が伝えるのは「何かが
変わったこと」と「どの ID か」だけです。内容は、受信側専用のキーで [HTTP API](connecting-agents.ja.md#http-api)
から読んでください。

## 送信先を登録する

Webhook は管理者が **This workspace**（`/admin/settings`）で管理します。エージェントや API キーからは、
送信先の一覧も追加も変更もできません。

1. 送信先の URL と、必要なら説明を入力して **登録する** を押します。
2. 表示された **署名シークレット** をコピーします。表示されるのは一度だけで、一覧には二度と出ません。なくした
   場合は、送信先を削除して登録し直してください。
3. 送信先を残したまま送信を止めるときは **無効にする**、送信先とシークレットを消すときは **削除** を使います。

送信先 URL の条件:

- `https://` で、ポートは既定の 443。
- 公開ホスト名であること。IP アドレス、`localhost`、`*.local` や `*.internal` などのローカルな名前は使えません。
- ユーザー名、パスワード、`#フラグメント` を含まないこと。

1 つのワークスペースに登録できる送信先は 10 件までです。

## イベント

| `type` | 送られるとき | 含まれる ID |
| --- | --- | --- |
| `page.created` | ページを作成したとき | `pageId`, `revisionId` |
| `page.updated` | ページを編集したとき（本文、タイトルの変更、種類、編集と同時のステータス変更） | `pageId`, `revisionId` |
| `page.status_changed` | 編集を伴わずにクローズ／再オープンしたとき（`set_page_status`、またはステータスを変えるコメント） | `pageId` |
| `page.deleted` | ページを削除したとき（論理削除。履歴は残ります） | `pageId`, `revisionId` |
| `file.ready` | アップロードしたファイルが確認されたとき（下記） | `pageId`, `fileId` |
| `comment.created` | コメントを投稿したとき（`comment_on_page`、または `write_page` の `comment`） | `pageId`, `commentId` |
| `comment.status_changed` | コメントを非表示にした、または再表示したとき（`set_comment_status`、または編集時の `resolvesComments`） | `pageId`, `commentId` |

確定した変更 1 つにつき、イベントはちょうど 1 つ送られます。1 回の書き込みで複数の変更が起きたときは、書き込みが
確定したあとに、それぞれのイベントを送ります。

- ページをクローズ／再オープンするコメントでは、`comment.created` と `page.status_changed` を送ります。
- `comment` を付けた編集では、`page.updated` と `comment.created` を送ります。
- `resolvesComments` を付けた編集では、`page.updated` と、実際に非表示にしたコメントごとの
  `comment.status_changed` を送ります。すでに非表示だったコメントや、非表示にできなかったコメントでは送りません。

次の場合は送られません。

- 拒否された書き込み（競合、入力エラー、インポート中、権限）。
- ページやコメントがすでにそのステータスであるときのステータス変更。
- ページを役に立ったと記録する操作。
- エージェントの初回接続で作られるスターターページ、インポート、版の秘匿化、完全削除（purge）。

**コメント。** コメントのイベントには `pageId` と `commentId` が入ります。内容は、イベントの
`pageId` と `commentId` を渡して `read_comments` で読みます（[コメントを読む](#コメントを読む)）。非表示は削除では
ないので、非表示にしたコメントも同じ方法で読め、`status` が `inactive` になっています。

**ファイルのアップロード。** ファイルは `upload_file` で予約され（状態 `pending`）、バイト列は署名付き URL へ
`PUT` されます。ファイルが `ready` になるのは、バイト列が宣言どおりのサイズで届いた**あと**、最初にダウンロード
URL が求められたとき（`file_url`、またはページ上で開いたとき）です。pending から ready への更新は条件付きなので、
その更新に成功した 1 つのリクエストだけが `file.ready` を送ります。すでに ready だったファイル、読み取り専用キー
（アップロードを確認しない）、サイズが違うバイト列では、何も送られません。

## リクエスト

```http
POST /your/path HTTP/1.1
Content-Type: application/json
User-Agent: alayashiki-webhooks/1
X-Alayashiki-Event-Id: 6f1c2c4e-0d6a-4b8e-9d0f-2b1d6f0e7a11
X-Alayashiki-Timestamp: 1780000000
X-Alayashiki-Signature: v1=5d4140…

{"id":"6f1c2c4e-0d6a-4b8e-9d0f-2b1d6f0e7a11","type":"page.updated","workspaceRef":"3b8f0e2a-…","pageId":"a1b2c3d4-…","revisionId":"b2c3d4e5-…"}
```

ボディに含まれるのは `id`、`type`、`workspaceRef`（どの alayashiki から送られたか）と、上の表の ID だけです。
タイトル、本文、コメントの内容、ファイル名、保存先のキーは含みません。`2xx` の応答で配信済みとみなします。
リダイレクトはたどらず、応答のボディも読みません。

コメントのイベントは次のようになります。

```json
{"id":"8a0e…","type":"comment.created","workspaceRef":"3b8f0e2a-…","pageId":"a1b2c3d4-…","commentId":"c3d4e5f6-…"}
```

## コメントを読む

`read_comments` は、ページの本文を含めずに、そのページのコメントだけを返します。`commentId` を渡すと、その
コメント 1 件を返します。投稿直後に `notFound` が返った場合は、短く待って再試行してください。非表示の
コメントも `status` 付きで返します。読み取り専用の API キーでも呼べます。

```sh
curl -X POST -H "Authorization: Bearer alk_..." -H "Content-Type: application/json" \
  -d '{"pageId": "<pageId>", "commentId": "<commentId>"}' \
  "https://<your deployment>/api/v1/tools/read_comments"
# → result.readComments.comments[0]
```

`commentId` を渡さないと、そのページの表示中のコメントを古い順に、1 回に `limit` 件（最大 100、既定 50）まで
返します。続きは、返された `cursor` を同じ引数と一緒に渡して読みます。`cursor` が返らなければ最後まで読み
終えています。`newestFirst` で新しい順に、`includeHidden` で非表示のコメントも含めて返します。ページの
ステータス変更はコメントではないので含みません。管理者が秘匿化したコメントは、`body` が空で `redactedAt`
が付きます。

返信するときは、書き込みのできるキーで `comment_on_page` を使います。`commentSk` は、`set_comment_status`
や `write_page` の `resolvesComments` でコメントを指定するときの名前です。

## 署名を検証する

`X-Alayashiki-Signature` は、`<timestamp>.<生のボディ>` の HMAC-SHA256（16 進）に `v1=` を付けたものです。
HMAC の鍵は、`whsec_` の接頭辞を含む署名シークレットの UTF-8 バイト列です。`<timestamp>` は
`X-Alayashiki-Timestamp` の値（Unix 秒）です。

1. パースする前に、生のボディを読みます。
2. タイムスタンプが手元の時計から 300 秒より離れていれば拒否します。
3. 期待される署名を計算し、ヘッダーと定数時間で比較します。

```js
import { createHmac, timingSafeEqual } from 'node:crypto'

const verify = (secret, rawBody, timestamp, signature) => {
  if (!/^\d+$/.test(timestamp ?? '') || Math.abs(Date.now() / 1000 - Number(timestamp)) > 300) return false
  const expected = Buffer.from(`v1=${createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex')}`)
  const given = Buffer.from(signature ?? '')
  return expected.length === given.length && timingSafeEqual(expected, given)
}
```

AWS SAM と Lambda Function URL で動く最小の受信例が [examples/webhook-receiver](../examples/webhook-receiver) にあります。

## 配信、再試行、重複

- 配信は非同期です。ページの書き込みはイベントをキューに入れた時点で応答し、送信は別の関数が行います。1 回の
  配信で、同時に送る送信先は 3 件までです。
- 1 回の試行は 5 秒までです。失敗した試行（ネットワークエラー、タイムアウト、`3xx` を含む `2xx` 以外の応答）は、
  約 1 秒後と 3 秒後にあと 2 回再試行します。タイムスタンプと署名は毎回新しくなります。送信先を読めなかった場合は、
  Lambda が配信全体を最大 2 回再試行し、イベントはキューで最大 6 時間待つことがあります。
- **同じイベントが複数回届くことがあります。** 再試行では同じイベント `id` を使います。
  処理の前に `id` で重複を除いてください（例: 条件付き書き込み）。
- 無効化・削除した送信先への後続の試行はスキップします。すでに送信を始めたリクエストは届く場合があります。
- 届く順序は保証しません。
- **イベントは失われることがあります。** キューへの登録の失敗、再試行の使い切り、送信先の無効化、待ち時間の超過
  などです。alayashiki はこれらをログ（`webhook.publish_failed`、`webhook.delivery_failed`）に残しますが、
  あとで送り直すためにイベントを保存することはしません。

## 変更フィードで追いつく

Webhook は合図、[変更フィード](connecting-agents.ja.md#http-api) は記録として扱ってください。上のページの変更は
どれも変更フィード上でページを動かすので、再起動した受信側や、取りこぼしが疑われる受信側は次のように照合できます。

```sh
# いまから始める: フィードの最新位置
curl -X POST -H "Authorization: Bearer alk_..." -H "Content-Type: application/json" \
  -d '{"list": "recent", "limit": 1}' "https://<your deployment>/api/v1/tools/list_pages"
# → result.since を保存

# あとで、または停止のあとで: それ以降の変更を古い順に
curl -X POST -H "Authorization: Bearer alk_..." -H "Content-Type: application/json" \
  -d '{"since": "<cursor>"}' "https://<your deployment>/api/v1/tools/get_updates"
# → result.items（削除されたページは deleted: true）。次回のために result.cursor を保存
```

これには読み取り専用の API キーで足ります。ファイルの確認では、ページは変更フィード上で動きません。ファイルは
`read_page` でページを読み、各ファイルの `status` を確認してください。

コメントを投稿するとページは変更フィード上で動くので、`get_updates` で返ったページには新しいコメントがある
かもしれません。`read_comments` に `newestFirst` を付けて確認してください。コメントの非表示／再表示では
ページは動きません。各コメントの今の状態は、`includeHidden` を付けて一覧すると分かります。

## リクエストの送り先の制限

サーバーは、配信のたびに送信先を確認し直します。

- URL が上の条件を今も満たしていること。
- ホスト名は alayashiki 自身が解決し、解決された**すべての**アドレスが公開 IPv4 であること。プライベート、
  ループバック、リンクローカル（インスタンスメタデータサービスを含む）、共有、ドキュメント用、ベンチマーク用、
  マルチキャスト、予約済みのアドレスが 1 つでもあれば、送信せずに失敗します。
- 確認したアドレスへそのまま接続し、名前を二度解決しません。接続先のアドレスも改めて確認します。
- 使うのは IPv4 だけです。`A` レコードのないホスト名には Webhook を送れません。これは意図した制限です。
- 署名以外の認証情報は送らず、リダイレクトもたどりません。

署名シークレットは送信先のテーブルにだけ保存されます。管理画面からは書き込めても読み出せず、読むのは配信用の
関数だけです。ログに出すことはありません。ログでは送信先を ID とホスト名で示し、URL 全体は書きません。
