package main

import (
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

func TestProxyScanUsesConfiguredConcurrency(t *testing.T) {
	const concurrency = 50
	started := make(chan struct{}, concurrency)
	release := make(chan struct{})
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		w.WriteHeader(http.StatusProxyAuthRequired)
	}))
	defer proxyServer.Close()
	entries, err := parseProxyList([]byte(proxyServer.Listener.Addr().String()))
	if err != nil {
		t.Fatal(err)
	}
	entries[0].generation = 1
	pool := &proxyPool{entries: entries, generation: 1}
	config := defaults()
	config.Threads = concurrency
	config.proxyPool = pool
	targets := make([]Target, concurrency)
	for i := range targets {
		targets[i] = Target{IP: "192.0.2.1", Port: 443}
	}
	server := &Server{}
	server.state.Running = true
	server.state.Total = len(targets)
	done := make(chan struct{})
	go func() { server.run(targets, config); close(done) }()
	received := 0
	deadline := time.After(3 * time.Second)
waitForWorkers:
	for received < concurrency {
		select {
		case <-started:
			received++
		case <-deadline:
			break waitForWorkers
		}
	}
	server.state.Lock()
	server.state.Stop = true
	server.state.Unlock()
	close(release)
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("扫描未能结束")
	}
	if received != concurrency {
		t.Fatalf("同时启动了 %d 个任务，预期 %d", received, concurrency)
	}
}
