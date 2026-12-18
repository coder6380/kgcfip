package main

import (
	"bytes"
	"context"
	"fmt"
	"log"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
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
		if enabled && (!strings.Contains(logs, `[DEBUG] 接口请求 | 方法：GET | 路径：/status | 状态码：200`) || !strings.Contains(logs, `[DEBUG] 延迟测试 | IP：127.0.0.1`)) {
			t.Fatalf("missing debug entries: %s", logs)
		}
		if strings.Contains(logs, "not-for-log") {
			t.Fatal("query string appeared in debug log")
		}
	}
}

func TestProxyLogsDoNotExposeCredentials(t *testing.T) {
	var output bytes.Buffer
	originalWriter, originalFlags := log.Writer(), log.Flags()
	log.SetOutput(&output)
	log.SetFlags(0)
	defer func() { log.SetOutput(originalWriter); log.SetFlags(originalFlags) }()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "http://private-user:private-password@127.0.0.1:8888")
	}))
	defer api.Close()
	if _, err := newProxyPool("", api.URL+"?token=private-token"); err != nil {
		t.Fatal(err)
	}
	logs := output.String()
	if !strings.Contains(logs, "[INFO] 代理 API 请求成功") || !strings.Contains(logs, "返回 1 个地址") {
		t.Fatalf("missing proxy API result: %s", logs)
	}
	for _, secret := range []string{"private-user", "private-password", "private-token"} {
		if strings.Contains(logs, secret) {
			t.Fatalf("log contains %s", secret)
		}
	}
}

func TestRepeatedWarningsAreSummarized(t *testing.T) {
	var output bytes.Buffer
	originalWriter, originalFlags := log.Writer(), log.Flags()
	log.SetOutput(&output)
	log.SetFlags(0)
	defer func() { log.SetOutput(originalWriter); log.SetFlags(originalFlags) }()
	var limiter logLimiter
	limiter.warn("proxy", "代理检查失败")
	limiter.warn("proxy", "代理检查失败")
	limiter.warn("proxy", "代理检查失败")
	if strings.Count(output.String(), "[WARN] 代理检查失败") != 1 {
		t.Fatal(output.String())
	}
	notice := limiter.notices["proxy"]
	notice.last = time.Now().Add(-31 * time.Second)
	limiter.notices["proxy"] = notice
	limiter.warn("proxy", "代理检查失败")
	if !strings.Contains(output.String(), "重复 2 次") {
		t.Fatal(output.String())
	}
}

func TestBatchLogsDistinguishCompletedAndStopped(t *testing.T) {
	var output bytes.Buffer
	originalWriter, originalFlags := log.Writer(), log.Flags()
	log.SetOutput(&output)
	log.SetFlags(0)
	defer func() { log.SetOutput(originalWriter); log.SetFlags(originalFlags) }()
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !handleTestWebSocket(w, r) {
			fmt.Fprint(w, testTraceResponse)
		}
	}))
	defer server.Close()
	ip, port := testEndpoint(t, server)
	targets := []Target{{IP: ip, Port: port}}
	config := trustedTestConfig(server)
	runner := &Server{}
	runner.state.Running = true
	runner.state.Total = len(targets)
	runner.run(targets, config)
	if !strings.Contains(output.String(), "批次完成") || !strings.Contains(output.String(), "通过：1") {
		t.Fatal(output.String())
	}
	output.Reset()
	runner.state.Running = true
	runner.state.Stop = true
	runner.state.Done = 0
	runner.run(targets, config)
	if !strings.Contains(output.String(), "批次已停止") || !strings.Contains(output.String(), "已测：0/1") {
		t.Fatal(output.String())
	}
}
