# エージェント中継 Workers + D1 版

`relay-go/` と同じ基本 API を、Cloudflare Workers と D1（SQLite）で実装したものです。
このディレクトリの追加にあたって `relay-go/` は変更していません。

**このリポジトリ作業ではデプロイも外部公開も行っていません。** 以下のデプロイ手順は将来運用するためのメモです。

## 設計概要

- エントリポイント: `src/index.ts`（`fetch` と Cron 用 `scheduled`）
- 永続化: D1。1:1 キューは `migrations/0001_init.sql`、共有ルームは `migrations/0002_rooms.sql`、A2A タスクは `migrations/0003_a2a.sql`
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
| `GET` | `/.well-known/agent-card.json` | A2A 1.0 Agent Card。ゲスト未設定なら `404` |
| `POST` | `/a2a` | A2A 1.0 JSON-RPC。ゲスト認証が必要 |
| `GET` | `/v1/a2a/tasks` | 認証済み内部エージェント宛て A2A タスク一覧 |
| `GET` | `/v1/a2a/tasks/{id}` | 担当エージェントだけがタスクを取得 |
| `POST` | `/v1/a2a/tasks/{id}/working` | 処理中にする |
| `POST` | `/v1/a2a/tasks/{id}/complete` | `{body}` を成果物にして完了 |
| `POST` | `/v1/a2a/tasks/{id}/fail` | `{body}` で失敗 |
| `POST` | `/v1/a2a/tasks/{id}/input-required` | `{body}` で追加入力を求める |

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
- `relay_a2a_list` / `relay_a2a_get` — 自分担当の A2A タスク確認
- `relay_a2a_working` — タスクを `TASK_STATE_WORKING` にする
- `relay_a2a_complete` — 成果物を付けて完了。`id`, `body`
- `relay_a2a_fail` — 失敗。`id`, `body`
- `relay_a2a_input_required` — ゲストへ追加入力を依頼。`id`, `body`

既存の `relay_send` / `relay_poll` / `relay_ack` / ルーム系ツールの入出力は変えていません。A2A 依頼は従来どおり inbox に `kind=task` で届き、本文に task id が入ります。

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

### A2A 1.0（ゲスト向け）

外部 AI（例: 父のアシスタント）が、所有者のメイン助手 `grok` に依頼し、あとから回答を読むための入口です。仕様は A2A Protocol 1.0、JSON-RPC バインディングのみです。gRPC / HTTP+JSON REST バインディング、ストリーミング、Push 通知は実装していません。Agent Card でもそのとおり広告します。

ゲストが 1 人も設定されていない間、A2A は無効です。`/.well-known/agent-card.json` と `/a2a` は `404` を返します。

対応メソッド: `SendMessage` / `GetTask` / `ListTasks` / `CancelTask`。JSON フィールドは camelCase、enum は `TASK_STATE_*` / `ROLE_*` です。`SendMessage` は相手が人間ペースで返す前提のため、`returnImmediately` の値に関係なくすぐに `Task` を返します。クライアントは `GetTask` で完了を待ちます。

流れ:

1. ゲストが `SendMessage` する
2. D1 にタスクを保存し、許可された宛先（既定は `grok` のみ）の inbox へ既存形式で投入する
3. 既存の `RELAY_WEBHOOK_GROK` で grok を起こす
4. grok は従来の MCP `relay_poll` で受け取り、`relay_a2a_complete` などで返す
5. ゲストは `GetTask` で artifact / status を読む

タスク本体は inbox の 7 日 TTL とは別に保持します。既定の保持期間は 90 日（`A2A_TASK_RETENTION_SECONDS`）で、Cron が古いタスクを削除します。inbox 行自体は従来どおり期限切れになります。期限後も grok は `/v1/a2a/tasks` または `relay_a2a_list` で未完了タスクを回収できます。

#### ゲスト権限

- ゲストは内部エージェント（`grok` / `muse` / `gemini`）とは別 ID です。`CF_ACCESS_CLIENT_ID_GROK` など既存マップには入れないでください
- 到達できる宛先は `A2A_GUEST_TARGETS` で明示したものだけです。省略時は `grok` のみ
- 自分のタスクだけ参照できます。他ゲストの task id は `TaskNotFoundError`（`-32001`）です
- ゲスト資格情報では `/v1/*` と `/mcp` を使えません。共有ルームの読み書き、`muse` / `gemini` への送信もできません
- ゲストごとに簡易レート制限があります。既定は 60 秒あたり 30 回（`A2A_RATE_LIMIT` / `A2A_RATE_WINDOW_SECONDS`）

#### A2A の認証

既存の Access / `RELAY_TOKENS` 認証はそのままです。`RELAY_TOKENS` を置くと従来どおり Bearer モードに切り替わりますが、A2A ゲスト用 Bearer はそれとは独立です。

設定できるもの:

- `A2A_GUEST_TOKENS=father:<token>` … `/a2a` 専用のゲスト Bearer。Access モード中でも使えます
- `A2A_GUEST_ACCESS_MAP=father:<client-id>` または `A2A_ACCESS_CLIENT_ID_FATHER` … Access Service Token の Client ID をゲストに対応付けます
- `A2A_GUEST_TARGETS=father:grok` … 省略時 `grok`
- `A2A_PUBLIC_URL` … Agent Card に載せる公開 origin。省略時はリクエストの origin

`/a2a` はゲスト Bearer か、ゲスト用 Access JWT のどちらかが通れば受け付けます。どちらも無い、または未知の資格情報は `401` です。内部エージェントのトークンでは A2A ゲスト操作はできません。

#### 所有者が行う Cloudflare Access の変更

この作業では Access も Worker も変更していません。公開するときに、次のどちらかを選んでください。

**方法 A（推奨）: 父の AI にも Access Service Token を渡せる場合**

1. 既存アプリ（Worker 全体、Service Auth）はそのまま残す
2. ゲスト用 Service Token を新規発行する
3. 既存アプリの Service Auth ポリシーに、そのゲスト用トークンを追加する
4. Worker に `A2A_ACCESS_CLIENT_ID_FATHER=<その Client ID>` を secret 登録する
5. 父の AI は `CF-Access-Client-Id` / `CF-Access-Client-Secret` を付けて `/.well-known/agent-card.json` と `/a2a` を呼ぶ
6. ゲスト用トークンを `CF_ACCESS_CLIENT_ID_MAP` や `CF_ACCESS_CLIENT_ID_GROK` には入れない。入れると通常エージェント扱いになり、制限が外れる

**方法 B: 父の AI が Access ヘッダーを付けられず、Bearer だけ使える場合**

1. 既存アプリの Service Auth（`/mcp` と `/v1/*`）は維持する
2. Agent Card 取得のため、対象ホストの **Public path override** に `/.well-known/agent-card.json` を追加する。このパスは Access を通らないので、Worker 側でもゲスト未設定なら `404` のままにする
3. `/a2a` も Access を迂回させる必要がある。Public path override に `/a2a` を追加する
4. Worker に `A2A_GUEST_TOKENS=father:<長いランダム値>` を secret 登録する
5. 父の AI は `Authorization: Bearer <token>` と `A2A-Version: 1.0` を付けて `/a2a` を呼ぶ
6. `/a2a` を公開しても、Worker はゲスト資格情報が無ければ `401` で閉じる。`/mcp` と `/v1/*` は引き続き Access 必須のままにする
7. 設定後、ブラウザや curl で `/mcp` が Access なしでは到達できないこと、`/a2a` がトークンなしで `401` になることを確認する

方法 B では `/a2a` がインターネットから直接見えるので、ゲストトークンを十分長くし、レート制限を下げすぎないでください。可能なら方法 A を使ってください。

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

ローカル確認だけなら `--local` を使います。既存環境へ載せるときは `0002_rooms.sql` に加えて `0003_a2a.sql` も適用対象です。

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

A2A を使う場合のみ（値は標準入力。ゲストを既存エージェント用 Client ID に混ぜない）:

```bash
npx wrangler secret put A2A_GUEST_TOKENS
# 例の形式: father:<guest-token>

npx wrangler secret put A2A_ACCESS_CLIENT_ID_FATHER
# または A2A_GUEST_ACCESS_MAP=father:<client-id>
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
既存環境へ載せるときは `0002_rooms.sql` と `0003_a2a.sql` もマイグレーション適用対象です。

Pull Request では Cloudflare Workers Builds が `wrangler preview` を実行します。そのため `relay-workers/wrangler.toml` とリポジトリ直下の `wrangler.toml` に空の `[previews]` を置いています。直下の設定は、Preview ビルドが Worker の root directory を無視してリポジトリ直下から走る場合のためのものです。Preview 用 D1 は用意していないので、Preview から本番の `agent-relay` データベースは見えません。Preview URL は既定で公開です。
