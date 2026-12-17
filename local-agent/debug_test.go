package main

import (
	"bytes"
	"context"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestDebugLogsRespectConfiguration(t *testing.T) {
	var output bytes.Buffer
	originalWriter, originalFlags := log.Writer(), log.Flags()
	log.SetOutput(&output)
	log.SetFlags(0)
	defer func() { log.SetOutput(originalWriter); log.SetFlags(originalFlags) }()

	for _, enabled := range []bool{false, true} {
		output.Reset()
		cfg := defaults()
		cfg.Debug = enabled
		server := &Server{cfg: cfg}
		response := httptest.NewRecorder()
		server.ServeHTTP(response, httptest.NewRequest(http.MethodGet, "/status?secret=not-for-log", nil))
		if response.Code != http.StatusOK {
			t.Fatalf("status: %d", response.Code)
		}
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		_ = measureContext(ctx, Target{IP: "127.0.0.1", Port: 443}, cfg)

		logs := output.String()
		if !enabled && logs != "" {
			t.Fatalf("debug disabled, got logs: %s", logs)
		}
		if enabled && (!strings.Contains(logs, `[DEBUG] HTTP method="GET" path="/status" status=200`) || !strings.Contains(logs, `[DEBUG] 延迟测试 ip="127.0.0.1"`)) {
			t.Fatalf("missing debug entries: %s", logs)
		}
		if strings.Contains(logs, "not-for-log") {
			t.Fatal("query string appeared in debug log")
		}
	}
}
