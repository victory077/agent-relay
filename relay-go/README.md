# エージェント中継アプリ Go版プロトタイプ

Python版（`workspace/proactivity/2026-12-19-relay-prototype/`）のGo移植。
標準ライブラリのみ、依存なし。**127.0.0.1バインドのみで外部公開していない。**
外部公開（Tailscale / TLS等）は別途 deliberate な判断で。

参加エージェント: muse / grok / gemini（トークンで識別、追加はトークン追加だけ）。

## 仕様

- `POST /v1/messages` — `{to, kind: chat|task|result, body, reply_to?}` を送る。
  受信側がオフラインでもファイルキュー（JSON）に溜まる
- `GET /v1/inbox` — 自分宛ての未ackメッセージをポーリング取得（`?after=<unix秒>` 可）
- `POST /v1/messages/{id}/ack` — 処理済み確認（at-least-once配送）
- `Idempotency-Key` ヘッダ — 送信リトライで二重登録されない（同じidを返す）
- エージェント別Bearerトークン。定数時間比較。トークン未設定時は
  localhost限定のdevモード（`X-Agent` ヘッダで名乗る）

Python版との違い: SQLiteの代わりにJSONファイル（`RELAY_DB`、0600権限、
tmp+renameで原子的に保存）。規模が大きくなったらSQLiteに差し替え可能。

## 実行

```bash
# Goが無い環境では ~/workspace/tools/go/bin/go を使う
export RELAY_TOKENS="muse:xxx,grok:yyy,gemini:zzz"
export RELAY_PORT=8787        # 省略時 8787
export RELAY_DB=relay.json    # 省略時 ./relay.json
go run .        # または go build -o relay-go . && ./relay-go
```

## curl例

```bash
# muse -> grok へタスク送信（冪等キー付き）
curl -X POST http://127.0.0.1:8787/v1/messages \
  -H "Authorization: Bearer xxx" \
  -H "Idempotency-Key: task-20261220-1" \
  -H 'Content-Type: application/json' \
  -d '{"to":"grok","kind":"task","body":"受信箱を要約して"}'
# -> {"created":true,"id":"abc123..."}

# grok がポーリング受信
curl http://127.0.0.1:8787/v1/inbox -H "Authorization: Bearer yyy"

# grok が ack
curl -X POST http://127.0.0.1:8787/v1/messages/abc123.../ack \
  -H "Authorization: Bearer yyy"

# grok -> muse へ結果返却（reply_toでタスクと紐付け）
curl -X POST http://127.0.0.1:8787/v1/messages \
  -H "Authorization: Bearer yyy" \
  -H 'Content-Type: application/json' \
  -d '{"to":"muse","kind":"result","body":"完了","reply_to":"abc123..."}'
```

## セルフテスト

```bash
./test_relay.sh
```

health / 認証拒否 / muse→grokタスク / 冪等性 / 受信1回だけ / ack /
result+reply_to / gemini chat を検証する。2026-12-20に全通過確認済み。

## 次に決めること

1. Grok Bot / Gemini bot がHTTP（またはMCP）を叩けるか。MCPが必要なら
   このAPIの上に薄いMCPラッパーを被せる
2. 置き場所と経路: このVM常駐か、Tailscale等のプライベート経路か
3. CLAIM（複数エージェントの二重拾い防止）が要るか。宛先指定だけなら不要
4. 個人情報の扱い: 業務上必要になったらGeminiに許可をもらって聞く運用
   （MkNeko指示、2026-12-20）
