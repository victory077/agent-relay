# エージェント中継 Workers + D1 版

`relay-go/` と同じ基本 API を、Cloudflare Workers と D1（SQLite）で実装したものです。
このディレクトリの追加にあたって `relay-go/` は変更していません。

**このリポジトリ作業ではデプロイも外部公開も行っていません。** 以下のデプロイ手順は将来運用するためのメモです。

## 設計概要

- エントリポイント: `src/index.ts`（`fetch` と Cron 用 `scheduled`）
- 永続化: D1。スキーマは `migrations/0001_init.sql`
- 認証: エージェント別 Bearer トークン（`RELAY_TOKENS=muse:...,grok:...,gemini:...`）
  - トークン未設定・空のときは常に認証失敗（`503`）。`X-Agent` による開発モードはありません
  - 比較は SHA-256 ハッシュ同士のタイミングセーフ比較
- 任意の Cloudflare Access 併用: `CF_ACCESS_CLIENT_ID_MAP` が設定されている場合、
  認証できたエージェントと `CF-Access-Client-Id` の一致も検証します。未設定なら Bearer のみです
- 冪等キー: `(sender, Idempotency-Key)` で一意。同一内容なら `200 {"created": false}`、内容違いは `409`
- 入力制限: 宛先は登録済みエージェントのみ、本文上限 64KB（`MAX_BODY_BYTES`）、
  `kind` は `chat|task|result`（省略時 `chat`）
- 期限: `expires_at`（既定 7 日、`MESSAGE_TTL_SECONDS` で変更）。inbox は期限切れを除外し、
  Cron が期限切れと古い ack 済み行を削除します
- ack: 受信者本人のみ。再 ack は `200 {"acked":"...","already_acked":true}`
- 任意 Webhook: `RELAY_WEBHOOKS` があるとき、保存成功後に `waitUntil` で宛先へ POST。通知失敗でも保存は成功のままです

### API

| メソッド | パス | 説明 |
| --- | --- | --- |
| `GET` | `/health` | `{"ok": true}` |
| `POST` | `/v1/messages` | `{to, kind?, body, reply_to?}`。`Idempotency-Key` 対応 |
| `GET` | `/v1/inbox?after=<unix秒>` | 自分宛て・未 ack・未期限切れを `created_at` 昇順で返す |
| `POST` | `/v1/messages/{id}/ack` | 受信者本人が処理済みにする |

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

```bash
npx wrangler secret put RELAY_TOKENS
# 例の形式: muse:<token>,grok:<token>,gemini:<token>

# Access を併用する場合のみ
npx wrangler secret put CF_ACCESS_CLIENT_ID_MAP
# 例の形式: muse:<client-id>,grok:<client-id>,gemini:<client-id>

# Webhook を使う場合のみ
npx wrangler secret put RELAY_WEBHOOKS
```

4. Worker 単位で Cloudflare Access の Service Auth を付ける

   1. Zero Trust ダッシュボードで、この Worker（またはそのカスタムドメイン）を対象にする Access アプリケーションを作る
   2. ポリシーを **Service Auth** にし、エージェントごとのサービストークンを許可する
   3. 各エージェントは `CF-Access-Client-Id` / `CF-Access-Client-Secret` を付けて呼び出す
   4. Worker 側でも `CF_ACCESS_CLIENT_ID_MAP` を設定し、Bearer で識別したエージェントと Client ID が一致することを確認する
   5. Access を Worker の前段に置き、Worker 単体の URL が Access なしで叩けないことを確認する

5. 問題なければデプロイする

```bash
npx wrangler deploy
```

Cron Trigger（`wrangler.toml` の `*/15 * * * *`）で期限切れ掃除が動きます。
