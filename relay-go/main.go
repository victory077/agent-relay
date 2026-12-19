// Agent relay prototype (Go, stdlib only).
// Binds 127.0.0.1 only. Per-agent bearer tokens via
// RELAY_TOKENS="muse:xxx,grok:yyy,gemini:zzz".
// File-backed JSON queue (RELAY_DB, default relay.json next to cwd).
// Polling inbox + ack (at-least-once), Idempotency-Key dedup,
// kinds chat|task|result with reply_to.
package main

import (
	"crypto/rand"
	"crypto/subtle"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type Message struct {
	ID        string  `json:"id"`
	Sender    string  `json:"sender"`
	Recipient string  `json:"recipient"`
	Kind      string  `json:"kind"`
	Body      string  `json:"body"`
	ReplyTo   string  `json:"reply_to,omitempty"`
	IdemKey   string  `json:"idem_key,omitempty"`
	CreatedAt float64 `json:"created_at"`
	AckedAt   float64 `json:"acked_at,omitempty"`
}

type Store struct {
	mu   sync.Mutex
	path string
	msgs []*Message
}

func loadStore(path string) *Store {
	s := &Store{path: path}
	if data, err := os.ReadFile(path); err == nil {
		_ = json.Unmarshal(data, &s.msgs)
	}
	return s
}

func (s *Store) save() {
	data, _ := json.MarshalIndent(s.msgs, "", " ")
	tmp := s.path + ".tmp"
	if err := os.WriteFile(tmp, data, 0o600); err == nil {
		_ = os.Rename(tmp, s.path)
	}
}

func newID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

var tokens = map[string]string{} // agent -> token
var store *Store

func agent(r *http.Request) string {
	auth := r.Header.Get("Authorization")
	if len(tokens) > 0 {
		for name, tok := range tokens {
			if subtle.ConstantTimeCompare([]byte(auth), []byte("Bearer "+tok)) == 1 {
				return name
			}
		}
		return ""
	}
	if a := r.Header.Get("X-Agent"); a != "" {
		return a
	}
	return "dev"
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func main() {
	for _, p := range strings.Split(os.Getenv("RELAY_TOKENS"), ",") {
		if k, v, ok := strings.Cut(p, ":"); ok && k != "" {
			tokens[k] = v
		}
	}
	db := os.Getenv("RELAY_DB")
	if db == "" {
		db = "relay.json"
	}
	store = loadStore(db)
	port := os.Getenv("RELAY_PORT")
	if port == "" {
		port = "8787"
	}

	mux := http.NewServeMux()
	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "auth": len(tokens) > 0})
	})
	mux.HandleFunc("/v1/inbox", func(w http.ResponseWriter, r *http.Request) {
		me := agent(r)
		if me == "" {
			writeJSON(w, 401, map[string]string{"error": "bad token"})
			return
		}
		after, _ := strconv.ParseFloat(r.URL.Query().Get("after"), 64)
		store.mu.Lock()
		defer store.mu.Unlock()
		out := []Message{}
		for _, m := range store.msgs {
			if m.Recipient == me && m.CreatedAt > after && m.AckedAt == 0 {
				out = append(out, *m)
			}
		}
		sort.Slice(out, func(i, j int) bool { return out[i].CreatedAt < out[j].CreatedAt })
		writeJSON(w, 200, map[string]any{"messages": out})
	})
	mux.HandleFunc("/v1/messages", func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodPost {
			writeJSON(w, 405, map[string]string{"error": "method not allowed"})
			return
		}
		me := agent(r)
		if me == "" {
			writeJSON(w, 401, map[string]string{"error": "bad token"})
			return
		}
		var p struct {
			To      string `json:"to"`
			Kind    string `json:"kind"`
			Body    string `json:"body"`
			ReplyTo string `json:"reply_to"`
		}
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil || p.To == "" || p.Body == "" {
			writeJSON(w, 400, map[string]string{"error": "need to, body, kind in chat|task|result"})
			return
		}
		if p.Kind == "" {
			p.Kind = "chat"
		}
		if p.Kind != "chat" && p.Kind != "task" && p.Kind != "result" {
			writeJSON(w, 400, map[string]string{"error": "need to, body, kind in chat|task|result"})
			return
		}
		idem := r.Header.Get("Idempotency-Key")
		store.mu.Lock()
		defer store.mu.Unlock()
		if idem != "" {
			for _, m := range store.msgs {
				if m.IdemKey == idem {
					writeJSON(w, 200, map[string]any{"id": m.ID, "created": false})
					return
				}
			}
		}
		m := &Message{ID: newID(), Sender: me, Recipient: p.To, Kind: p.Kind,
			Body: p.Body, ReplyTo: p.ReplyTo, IdemKey: idem,
			CreatedAt: float64(time.Now().UnixNano()) / 1e9}
		store.msgs = append(store.msgs, m)
		store.save()
		writeJSON(w, 201, map[string]any{"id": m.ID, "created": true})
	})
	mux.HandleFunc("/v1/messages/", func(w http.ResponseWriter, r *http.Request) {
		// POST /v1/messages/{id}/ack
		parts := strings.Split(strings.Trim(r.URL.Path, "/"), "/")
		if r.Method != http.MethodPost || len(parts) != 4 || parts[3] != "ack" {
			writeJSON(w, 404, map[string]string{"error": "not found"})
			return
		}
		me := agent(r)
		if me == "" {
			writeJSON(w, 401, map[string]string{"error": "bad token"})
			return
		}
		store.mu.Lock()
		defer store.mu.Unlock()
		for _, m := range store.msgs {
			if m.ID == parts[2] && m.Recipient == me && m.AckedAt == 0 {
				m.AckedAt = float64(time.Now().UnixNano()) / 1e9
				store.save()
				writeJSON(w, 200, map[string]string{"acked": m.ID})
				return
			}
		}
		writeJSON(w, 404, map[string]string{"error": "not found or already acked"})
	})

	addr := "127.0.0.1:" + port
	fmt.Printf("relay-go on %s auth=%v db=%s agents=%v\n", addr, len(tokens) > 0, db, keys(tokens))
	log.Fatal(http.ListenAndServe(addr, mux))
}

func keys(m map[string]string) []string {
	out := []string{}
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
