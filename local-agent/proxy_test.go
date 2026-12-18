package main

import (
	"bufio"
	"context"
	"encoding/base64"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func measurePlainHTTPWithConfig(ctx context.Context, target Target, timeout time.Duration, cfg Config) (int64, error) {
	address := net.JoinHostPort(target.IP, fmt.Sprint(target.Port))
	conn, err := cfg.dial(ctx, address, timeout)
	if err != nil {
		return 0, err
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(timeout))
	if _, err := fmt.Fprintf(conn, "GET / HTTP/1.1\r\nHost: %s\r\nConnection: close\r\n\r\n", address); err != nil {
		return 0, err
	}
	resp, err := http.ReadResponse(bufio.NewReader(conn), nil)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	return 1, nil
}

func TestProxyPoolSourcesAndRotation(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"data":["socks5://127.0.0.1:2345"]}`) }))
	defer api.Close()
	pool, err := newProxyPool("127.0.0.1:1234", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	cfg := defaults()
	cfg.proxyPool = pool
	first, err := cfg.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	second, err := cfg.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if first.proxy.url.Scheme != "http" || second.proxy.url.Scheme != "socks5" {
		t.Fatal("proxy rotation failed")
	}
	pool.refreshed = time.Now().Add(-2 * time.Minute)
	api.Close()
	if _, err := cfg.withProxy(context.Background()); err == nil {
		t.Fatal("failed API refresh must not fall back to direct or stale proxies")
	}
}

func TestHTTPConnectRoutesAllMeasurementStages(t *testing.T) {
	var connects atomic.Int32
	var unauthorized atomic.Int32
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		if r.URL.Path == "/generate_204" {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		if r.URL.Path == "/__down" {
			w.Header().Set("Content-Type", "application/octet-stream")
			data := make([]byte, 32768)
			for {
				if _, err := w.Write(data); err != nil {
					return
				}
			}
		}
		fmt.Fprint(w, testTraceResponse)
	}))
	defer upstream.Close()
	// TLS test server cannot also serve plain HTTP, so latency uses a separate
	// direct HTTP target while the same proxy forwards both destinations.
	plain := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(400) }))
	defer plain.Close()
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodConnect || r.Header.Get("Proxy-Authorization") != "Basic "+base64.StdEncoding.EncodeToString([]byte("user:pass")) {
			unauthorized.Add(1)
			w.WriteHeader(407)
			return
		}
		up, err := net.Dial("tcp", r.Host)
		if err != nil {
			w.WriteHeader(502)
			return
		}
		hijacker := w.(http.Hijacker)
		client, _, err := hijacker.Hijack()
		if err != nil {
			up.Close()
			return
		}
		connects.Add(1)
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() { defer client.Close(); defer up.Close(); _, _ = io.Copy(up, client) }()
		_, _ = io.Copy(client, up)
	}))
	defer proxyServer.Close()
	entries, err := parseProxyList([]byte(strings.Replace(proxyServer.URL, "http://", "http://user:pass@", 1)))
	if err != nil {
		t.Fatal(err)
	}
	cfg := trustedTestConfig(upstream)
	cfg.proxy = &entries[0]
	ip, port := testEndpoint(t, upstream)
	conn, err := cfg.dial(context.Background(), net.JoinHostPort(ip, fmt.Sprint(port)), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	conn.Close()
	plainIP, plainPort := testEndpoint(t, plain)
	if _, err := measurePlainHTTPWithConfig(context.Background(), Target{IP: plainIP, Port: plainPort}, time.Second, cfg); err != nil {
		t.Fatal(err)
	}
	if result := measure(Target{IP: ip, Port: port}, cfg); !result.OK {
		t.Fatalf("proxied scan failed: %+v", result)
	}
	if _, err := measureDownload(context.Background(), measurementRequest{IP: ip, Port: port, DurationMs: 100}, cfg); err != nil {
		t.Fatal(err)
	}
	if connects.Load() < 7 || unauthorized.Load() != 0 {
		t.Fatalf("connects=%d unauthorized=%d", connects.Load(), unauthorized.Load())
	}
}

func TestProxyFailureDoesNotConnectDirectly(t *testing.T) {
	var received atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { received.Add(1); w.WriteHeader(200) }))
	defer server.Close()
	ip, port := testEndpoint(t, server)
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusForbidden) }))
	defer proxyServer.Close()
	entries, err := parseProxyList([]byte(proxyServer.URL))
	if err != nil {
		t.Fatal(err)
	}
	cfg := defaults()
	cfg.proxy = &entries[0]
	if _, err := measurePlainHTTPWithConfig(context.Background(), Target{IP: ip, Port: port}, time.Second, cfg); err == nil {
		t.Fatal("expected proxy failure")
	}
	if received.Load() != 0 {
		t.Fatal("request fell back to direct connection")
	}
}

func TestSOCKS5ConnectsToTarget(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(400) }))
	defer target.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	done := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err != nil {
			done <- err
			return
		}
		defer conn.Close()
		header := make([]byte, 2)
		if _, err = io.ReadFull(conn, header); err != nil {
			done <- err
			return
		}
		methods := make([]byte, int(header[1]))
		if _, err = io.ReadFull(conn, methods); err != nil {
			done <- err
			return
		}
		if _, err = conn.Write([]byte{5, 0}); err != nil {
			done <- err
			return
		}
		request := make([]byte, 10)
		if _, err = io.ReadFull(conn, request); err != nil {
			done <- err
			return
		}
		if request[0] != 5 || request[1] != 1 || request[3] != 1 {
			done <- fmt.Errorf("unexpected SOCKS request")
			return
		}
		address := net.JoinHostPort(net.IP(request[4:8]).String(), fmt.Sprint(int(request[8])<<8|int(request[9])))
		upstream, err := net.Dial("tcp", address)
		if err != nil {
			done <- err
			return
		}
		defer upstream.Close()
		if _, err = conn.Write([]byte{5, 0, 0, 1, 127, 0, 0, 1, 0, 1}); err != nil {
			done <- err
			return
		}
		go func() { _, _ = io.Copy(upstream, conn); upstream.Close() }()
		_, _ = io.Copy(conn, upstream)
		done <- nil
	}()
	entries, err := parseProxyList([]byte("socks5://" + listener.Addr().String()))
	if err != nil {
		t.Fatal(err)
	}
	cfg := defaults()
	cfg.proxy = &entries[0]
	ip, port := testEndpoint(t, target)
	if _, err := measurePlainHTTPWithConfig(context.Background(), Target{IP: ip, Port: port}, time.Second, cfg); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done:
		if err != nil {
			t.Fatal(err)
		}
	case <-time.After(time.Second):
		t.Fatal("SOCKS proxy did not finish")
	}
}
