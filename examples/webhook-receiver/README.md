# Webhook receiver example (AWS SAM)

[日本語](#日本語)

A minimal receiver for alayashiki's signed webhooks: one Lambda function behind a Function URL. It
checks the signature and the timestamp, and logs each event's `id` and `type`, nothing more. The
handler (`src/index.mjs`) has no dependencies to install. It uses `node:crypto` and the AWS SDK that
ships with the `nodejs22.x` runtime. See [docs/webhooks.md](../../docs/webhooks.md) for what
alayashiki sends.

This is an example to copy. alayashiki does not deploy it.

## Use it

You need the AWS SAM CLI and credentials for the account to deploy into.

```sh
cd examples/webhook-receiver
sam build
sam deploy --guided          # note the WebhookUrl and SigningSecretArn outputs
```

1. In alayashiki, open **This workspace** (`/admin/settings`) as an administrator and register the
   `WebhookUrl` output as a destination. Copy the signing secret it shows. It is shown only once.
2. Store it in the secret the stack created, replacing the random placeholder:

   ```sh
   read -rs SECRET   # paste the whsec_... value; it is not echoed or kept in shell history
   printf '%s' "$SECRET" | aws secretsmanager put-secret-value --secret-id '<SigningSecretArn>' --secret-string file:///dev/stdin
   unset SECRET
   ```

3. Edit a page. The function's log shows `{"event":"webhook.received","id":"…","type":"page.updated"}`.

Until step 2, every request is refused with 401 because the placeholder is not the signing key. A
warm function can keep the old value for up to five minutes. Delete the stack with `sam delete`.

## What it checks

- `X-Alayashiki-Signature` must equal `v1=` + hex HMAC-SHA256 of `<X-Alayashiki-Timestamp>.<raw body>`,
  keyed with the signing secret. It is compared in constant time.
- The timestamp must be within 300 seconds of now.
- Delivery can repeat, so the same `id` can arrive again. A real receiver dedupes on `id`
  before acting (for example, with a DynamoDB conditional put). It reads anything more through the
  alayashiki HTTP API, and catches up on missed page changes with `get_updates`.

## Specs used

- `AWS::Serverless::Function` `FunctionUrlConfig` and the generated `<FunctionLogicalId>Url`
  resource: <https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-property-function-functionurlconfig.html>
- SAM policy template `AWSSecretsManagerGetSecretValuePolicy`:
  <https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-policy-template-list.html>
- `AWS::Lambda::Permission` `InvokedViaFunctionUrl`, and the Function URL permission model:
  <https://docs.aws.amazon.com/lambda/latest/dg/urls-auth.html>

---

## 日本語

alayashiki の署名付き Webhook を受け取る最小構成の例です。Lambda 関数 1 つを Function URL で公開します。
署名とタイムスタンプを検証し、各イベントの `id` と `type` だけをログに出します。ハンドラー（`src/index.mjs`）
にインストールが必要な依存はありません。`node:crypto` と、`nodejs22.x` ランタイムに含まれる AWS SDK
だけを使います。alayashiki が送る内容は [docs/webhooks.ja.md](../../docs/webhooks.ja.md) を参照してください。

コピーして使うための例です。alayashiki がこれをデプロイすることはありません。

### 使い方

AWS SAM CLI と、デプロイ先アカウントの認証情報が必要です。

```sh
cd examples/webhook-receiver
sam build
sam deploy --guided          # 出力の WebhookUrl と SigningSecretArn を控える
```

1. alayashiki に管理者としてサインインし、**This workspace**（`/admin/settings`）で出力の `WebhookUrl`
   を送信先として登録します。表示された署名シークレットをコピーします。表示されるのは一度だけです。
2. スタックが作ったシークレットに保存し、ランダムな仮の値を置き換えます。

   ```sh
   read -rs SECRET   # whsec_... を貼り付ける。画面にもシェル履歴にも残らない
   printf '%s' "$SECRET" | aws secretsmanager put-secret-value --secret-id '<SigningSecretArn>' --secret-string file:///dev/stdin
   unset SECRET
   ```

3. ページを編集すると、関数のログに `{"event":"webhook.received","id":"…","type":"page.updated"}` が出ます。

手順 2 までは仮の値が署名鍵と一致しないため、すべて 401 で拒否されます。起動済みの関数は古い値を最大 5 分間
使い続けることがあります。削除は `sam delete` です。

### 検証している内容

- `X-Alayashiki-Signature` が、署名シークレットを鍵とした `<X-Alayashiki-Timestamp>.<生のボディ>` の
  HMAC-SHA256（16 進）に `v1=` を付けたものと一致すること。比較は定数時間で行います。
- タイムスタンプが現在から 300 秒以内であること。
- 同じ `id` が再度届くことがあります。実際の受信側は、処理の前に `id` で重複を
  除いてください（例: DynamoDB の条件付き書き込み）。詳しい内容は alayashiki の HTTP API で読み、取りこぼした
  ページの変更は `get_updates` で追いつきます。
