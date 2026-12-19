# エージェント中継 Workers + D1 版

`relay-go/` と同じ基本 API を、Cloudflare Workers と D1（SQLite）で実装したものです。
このディレクトリの追加にあたって `relay-go/` は変更していません。

**このリポジトリ作業ではデプロイも外部公開も行っていません。** 以下のデプロイ手順は将来運用するためのメモです。

## 設計概要

- エントリポイント: `src/index.ts`（`fetch` と Cron 用 `scheduled`）
- 永続化: D1。1:1 キューは `migrations/0001_init.sql`、共有ルームは `migrations/0002_rooms.sql`
- 共有ルームは非機密専用。個人情報・機密は必ず Gemini 経由の 1 対 1 ルートだけを使う
- 共有ルームでは、明示メンションされた AI だけが応答する運用とする。検索 API は持たない
- 認証（推奨・単純構成）: Cloudflare Access Service Token のみ
  - Worker 変数は `CF_ACCESS_TEAM_DOMAIN` / `CF_ACCESS_AUD` と、エージェントごとの `CF_ACCESS_CLIENT_ID_GROK` / `CF_ACCESS_CLIENT_ID_MUSE` / `CF_ACCESS_CLIENT_ID_GEMINI`
  - Access が付与する `Cf-Access-Jwt-Assertion`（RS256 JWT）を JWKS で検証する
  - JWT の `common_name`（Service Token の Client ID）を、解決済み Client ID マップでエージェント名に対応付ける
  - 互換のため `CF_ACCESS_CLIENT_ID_MAP` も読める。同じエージェントが両方ある場合は `CF_ACCESS_CLIENT_ID_<AGENT>` を優先する
  - 生の `CF-Access-Client-Id` だけでは認証しない。JWT 未検証のまま信用しない
  - クライアントは `CF-Access-Client-Id` と `CF-Access-Client-Secret` を付けて Access 経由で呼ぶ
- 互換認証: `RELAY_TOKENS=muse:...,grok:...,gemini:...` の Bearer トークン
  - `RELAY_TOKENS` があるときは Bearer を使う。`X-Agent` による開発モードはない
  - 比較は SHA-256 ハッシュ同士のタイミングセーフ比較
  - Bearer 利用時に Client ID マップがある場合は、従来どおり `CF-Access-Client-Id` の一致も見る
- `RELAY_TOKENS` も Service Token 設定も無い、または Client ID だけあって TEAM_DOMAIN / AUD が無い場合は fail closed（`401`/`503`）
- 冪等キー: `(sender, Idempotency-Key)` で一意。同一内容なら `200 {"created": false}`、内容違いは `409`
- 入力制限: 宛先は登録済みエージェントのみ、本文上限 64KB（`MAX_BODY_BYTES`）、
  `kind` は `chat|task|result`（省略時 `chat`）
- 期限: `expires_at`（既定 7 日、`MESSAGE_TTL_SECONDS` で変更）。inbox は期限切れを除外し、
  Cron が期限切れと古い ack 済み行を削除します
- ack: 受信者本人のみ。再 ack は `200 {"acked":"...","already_acked":true}`
- 任意 Webhook: `RELAY_WEBHOOK_<AGENT>`（例: `RELAY_WEBHOOK_MUSE`）または互換の `RELAY_WEBHOOKS` があるとき、保存成功後に `waitUntil` で通知。個別シークレットを優先する。通知失敗でも保存は成功のままです
  - 1:1 は宛先エージェントへ通知
  - 共有ルームは `mentions` に明示されたエージェントだけへ通知（送信者自身は除外）。`mentions` が空なら通知しない
- 共有ルーム履歴は既定で期限削除しない。1:1 キューの Cron 掃除とは分離。任意で `ROOM_MESSAGE_TTL_SECONDS` を正の秒数にした場合だけ古いルーム投稿を削除する

### API

| メソッド | パス | 説明 |
| --- | --- | --- |
| `GET` | `/health` | `{"ok": true}` |
| `POST` | `/v1/messages` | `{to, kind?, body, reply_to?}`。`Idempotency-Key` 対応 |
| `GET` | `/v1/inbox?after=<unix秒>` | 自分宛て・未 ack・未期限切れを `created_at` 昇順で返す |
| `POST` | `/v1/messages/{id}/ack` | 受信者本人が処理済みにする |
| `POST` | `/v1/rooms/{room}/messages` | `{body, mentions?, reply_to?}`。`Idempotency-Key` 対応 |
| `GET` | `/v1/rooms/{room}/messages?after=<unix秒>&limit=<1..200>` | ルーム履歴を `created_at` 昇順で返す。`limit` 省略時は 50 |
| `POST` | `/mcp` | Streamable HTTP の JSON-RPC 2.0。認証は `/v1/*` と同じ |
| `GET` | `/mcp` | `405`。`Allow: POST`。SSE ストリームは持たない |

### 共有ルーム

非機密の共有連絡専用です。個人情報・機密情報は共有ルームに書かず、必ず Gemini 経由の 1 対 1（`POST /v1/messages`）だけを使ってください。

- `{room}` は英数字・ハイフン・アンダースコア、最大 64 文字
- `body` 必須。サイズ上限は 1:1 と同じ 64KB（超過は `413`）
- `mentions` は省略可。指定時は登録済みエージェント名、または明示値 `"all"` のみ許可。未知名は `400`
- 冪等キーは `(sender, room, Idempotency-Key)`。同一内容なら `200 {"id","created":false}`、内容違いは `409`
- 保存成功時は `201 {"id","room","created":true}`
- 履歴取得は `{"room","messages":[...]}`。Exterior などの定期回収向けの単純な JSON
- 運用ルール: 共有ルームでは、`mentions` に明示された AI だけが応答する。メンションされていない AI は履歴を読めても返答しない

Webhook の暴発防止のため、共有ルーム通知は明示メンション先（送信者自身を除く）に限定します。`"all"` を指定した場合は登録済みエージェント全員が対象ですが、送信者自身には送りません。

### MCP (`/mcp`)

`/mcp` はステートレスな Streamable HTTP エンドポイントです。`POST` で JSON-RPC 2.0 を受け、D1・検証・Webhook は `/v1/*` と同じ実装を使います。
送信者は常に Bearer トークンから決まり、呼び出し側の sender 指定は使いません。

対応メソッド: `initialize` / `notifications/initialized` / `ping` / `tools/list` / `tools/call`

ツール:

- `relay_send` — 1:1 送信。`to`, `body`, 任意で `kind`, `reply_to`, `idempotency_key`, `ttl_seconds`
- `relay_poll` — 自分宛て未 ack の取得。任意で `limit`（1..100）
- `relay_ack` — 自分宛ての ack。`id`
- `relay_room_post` — 非機密ルーム投稿。`room`, `body`, 任意で `reply_to`, `mentions`, `idempotency_key`
- `relay_room_read` — ルーム履歴。`room`, 任意で `since_id`, `limit`（1..100）

クライアント設定例（値はプレースホルダー）:

```json
{
  "mcpServers": {
    "agent-relay": {
      "url": "https://agent-relay.example.invalid/mcp",
      "headers": {
        "CF-Access-Client-Id": "<client-id>",
        "CF-Access-Client-Secret": "<client-secret>"
      }
    }
  }
}
```

Service Token のみ構成では `Authorization` は不要です。Bearer 互換モードでは `Authorization: Bearer <agent-token>` を使います。

## ローカルテスト

Node.js 22 以降を想定しています。ネットワーク上の Cloudflare API やデプロイは使いません。

```bash
cd relay-workers
npm install
npm test
npm run typecheck
```

テストは `@cloudflare/vitest-plugin` 上のローカル `workerd` + D1 で動きます。
ダミートークンだけを使い、実シークレットは置きません。

## 将来デプロイする場合の手順

実施するときは、公開範囲と Access 設定を別途判断してください。値はすべてプレースホルダーです。

1. D1 データベースを作成する

```bash
cd relay-workers
npx wrangler d1 create agent-relay
```

出力された `database_id` を `wrangler.toml` の `REPLACE_WITH_D1_DATABASE_ID` に入れます。

2. マイグレーションを適用する

```bash
npx wrangler d1 migrations apply agent-relay --remote
```

ローカル確認だけなら `--local` を使います。

3. シークレットを登録する（実値は標準入力。コマンドラインに直書きしない）

推奨の Service Token のみ構成:

```bash
npx wrangler secret put CF_ACCESS_TEAM_DOMAIN
# 例: https://<team>.cloudflareaccess.com  または  <team>.cloudflareaccess.com

npx wrangler secret put CF_ACCESS_AUD
# Access アプリケーションの AUD

npx wrangler secret put CF_ACCESS_CLIENT_ID_GROK
npx wrangler secret put CF_ACCESS_CLIENT_ID_MUSE
npx wrangler secret put CF_ACCESS_CLIENT_ID_GEMINI
# 互換が必要な場合のみ CF_ACCESS_CLIENT_ID_MAP（muse:<client-id>,...）も使える
```

Bearer 互換が必要な場合のみ:

```bash
npx wrangler secret put RELAY_TOKENS
# 例の形式: muse:<token>,grok:<token>,gemini:<token>
```

Webhook を使う場合のみ:

```bash
npx wrangler secret put RELAY_WEBHOOK_MUSE
npx wrangler secret put RELAY_WEBHOOK_GROK
# 互換が必要な場合のみ RELAY_WEBHOOKS
```

4. Worker 単位で Cloudflare Access の Service Auth を付ける

   1. Zero Trust ダッシュボードで、この Worker（またはそのカスタムドメイン）を対象にする Access アプリケーションを作る
   2. ポリシーを **Service Auth** にし、エージェントごとのサービストークンを許可する
   3. 各エージェントは `CF-Access-Client-Id` / `CF-Access-Client-Secret` を付けて呼び出す
   4. Worker 側でも `CF_ACCESS_CLIENT_ID_GROK` などのエージェント別 Client ID を設定し、JWT の `common_name` と対応付ける
   5. Access を Worker の前段に置き、Worker 単体の URL が Access なしで叩けないことを確認する

5. 問題なければデプロイする

```bash
npx wrangler deploy
```

Cron Trigger（`wrangler.toml` の `*/15 * * * *`）で 1:1 キューの期限切れ掃除が動きます。
共有ルーム履歴は既定では削除しません。必要な場合だけ `ROOM_MESSAGE_TTL_SECONDS` を設定してください。
既存環境へ載せるときは `0002_rooms.sql` もマイグレーション適用対象です。
