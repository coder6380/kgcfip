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
	"strconv"
	"strings"
	"sync"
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
	api.Close()
	if _, err := cfg.withProxy(context.Background()); err != nil {
		t.Fatal("selecting an existing proxy must not refresh the API:", err)
	}
}

func TestExpiredProxyRefreshesOnceAcrossConcurrentScans(t *testing.T) {
	dead, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	deadAddress := dead.Addr().String()
	dead.Close()
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			return
		}
		defer client.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
	}))
	defer proxyServer.Close()
	var requests atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			fmt.Fprint(w, deadAddress)
			return
		}
		fmt.Fprint(w, proxyServer.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	base := defaults()
	base.proxyPool = pool
	configs := make([]Config, 16)
	for i := range configs {
		configs[i], err = base.withProxy(context.Background())
		if err != nil {
			t.Fatal(err)
		}
	}
	var group sync.WaitGroup
	for _, config := range configs {
		group.Add(1)
		go func(config Config) {
			defer group.Done()
			connection, err := config.dial(context.Background(), "192.0.2.1:443", time.Second)
			if err != nil {
				t.Errorf("replacement failed: %v", err)
				return
			}
			connection.Close()
		}(config)
	}
	group.Wait()
	if got := requests.Load(); got != 2 {
		t.Fatalf("API called %d times, want 2", got)
	}
}

func TestTargetFailureDoesNotRefreshProxy(t *testing.T) {
	healthServer := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// 模拟代理复查较慢，但代理本身仍然可用。
		time.Sleep(3200 * time.Millisecond)
		fmt.Fprint(w, "h=127.0.0.1\nip=192.0.2.1\ncolo=HKG\n")
	}))
	defer healthServer.Close()
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host != "127.0.0.1:443" {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		upstream, err := net.Dial("tcp", healthServer.Listener.Addr().String())
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			upstream.Close()
			return
		}
		defer client.Close()
		defer upstream.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() { _, _ = io.Copy(upstream, client); upstream.Close() }()
		_, _ = io.Copy(client, upstream)
	}))
	defer proxyServer.Close()
	var requests atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		fmt.Fprint(w, proxyServer.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	config := trustedTestConfig(healthServer)
	config.HTTPHost = "127.0.0.1"
	config.proxyPool = pool
	config, err = config.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := config.dial(context.Background(), "192.0.2.1:443", time.Second); err == nil {
		t.Fatal("expected target failure")
	}
	if got := requests.Load(); got != 1 {
		t.Fatalf("API called %d times, want 1", got)
	}
}

func TestProxyErrorTriggersOneRefreshAndCooldown(t *testing.T) {
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusProxyAuthRequired)
	}))
	defer proxyServer.Close()
	var requests atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		fmt.Fprint(w, proxyServer.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	config := defaults()
	config.proxyPool = pool
	for i := 0; i < 3; i++ {
		selected, err := config.withProxy(context.Background())
		if err == nil {
			_, err = selected.dial(context.Background(), "192.0.2.1:443", time.Second)
		}
		if err == nil {
			t.Fatal("expected proxy error")
		}
	}
	if got := requests.Load(); got != 2 {
		t.Fatalf("API called %d times, want 2", got)
	}
	if len(pool.entries) != 1 {
		t.Fatal("unverified replacement should remain available for later checks")
	}
}

func TestProviderAuthenticationErrorsTriggerOneRefresh(t *testing.T) {
	for _, status := range []int{providerProxyAuthFailed435, providerProxyAuthFailed436} {
		t.Run(strconv.Itoa(status), func(t *testing.T) {
			proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(status)
			}))
			defer proxyServer.Close()
			var calls atomic.Int32
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				calls.Add(1)
				fmt.Fprint(w, proxyServer.Listener.Addr().String())
			}))
			defer api.Close()
			pool, err := newProxyPool("", api.URL)
			if err != nil {
				t.Fatal(err)
			}
			config := defaults()
			config.proxyPool = pool
			for i := 0; i < 3; i++ {
				selected, err := config.withProxy(context.Background())
				if err == nil {
					_, err = selected.dial(context.Background(), "192.0.2.1:443", time.Second)
				}
				if err == nil {
					t.Fatal("expected provider authentication failure")
				}
			}
			if got := calls.Load(); got != 2 {
				t.Fatalf("API called %d times, want 2", got)
			}
		})
	}
}

func TestProxyClosesWithoutResponseDoesNotSpendQuota(t *testing.T) {
	expiredProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			connection.Close()
		}
	}))
	defer expiredProxy.Close()
	workingProxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			defer connection.Close()
			_, _ = io.WriteString(connection, "HTTP/1.1 200 Connection Established\r\n\r\n")
		}
	}))
	defer workingProxy.Close()
	var requests atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if requests.Add(1) == 1 {
			fmt.Fprint(w, expiredProxy.Listener.Addr().String())
			return
		}
		fmt.Fprint(w, workingProxy.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	config := defaults()
	config.proxyPool = pool
	selected, err := config.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	if _, err := selected.dial(context.Background(), "192.0.2.1:443", time.Second); err == nil {
		t.Fatal("expected indeterminate proxy failure")
	}
	if got := requests.Load(); got != 1 {
		t.Fatalf("API called %d times, want 1", got)
	}
}

func TestIndeterminateProxyFailureIsNotRecheckedTwice(t *testing.T) {
	for _, operation := range []string{"latency", "download"} {
		t.Run(operation, func(t *testing.T) {
			var connects atomic.Int32
			proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				connects.Add(1)
				connection, _, err := w.(http.Hijacker).Hijack()
				if err == nil {
					connection.Close()
				}
			}))
			defer proxyServer.Close()
			pool, err := newProxyPool(proxyServer.Listener.Addr().String(), "")
			if err != nil {
				t.Fatal(err)
			}
			config := defaults()
			config.proxyPool = pool
			selected, err := config.withProxy(context.Background())
			if err != nil {
				t.Fatal(err)
			}
			if operation == "latency" {
				result := measure(Target{IP: "192.0.2.1", Port: 443}, selected)
				if !result.proxyFailure {
					t.Fatalf("expected proxy failure: %+v", result)
				}
			} else {
				_, err = measureDownload(context.Background(), measurementRequest{IP: "192.0.2.1", Port: 443, DurationMs: 100}, selected)
				if err == nil {
					t.Fatal("expected proxy failure")
				}
			}
			if got := connects.Load(); got != 3 {
				t.Fatalf("CONNECT 请求次数 = %d，预期 1 次目标连接加 2 次代理复查", got)
			}
		})
	}
}

func TestExpiredProxy407RetriesCompleteMeasurement(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		fmt.Fprint(w, "h=127.0.0.1\nip=192.0.2.1\ncolo=HKG\n")
	}))
	defer upstream.Close()
	expired := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusProxyAuthRequired)
	}))
	defer expired.Close()
	working := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		upstreamConn, err := net.Dial("tcp", upstream.Listener.Addr().String())
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		client, _, err := w.(http.Hijacker).Hijack()
		if err != nil {
			upstreamConn.Close()
			return
		}
		defer client.Close()
		defer upstreamConn.Close()
		_, _ = io.WriteString(client, "HTTP/1.1 200 Connection Established\r\n\r\n")
		go func() { _, _ = io.Copy(upstreamConn, client); upstreamConn.Close() }()
		_, _ = io.Copy(client, upstreamConn)
	}))
	defer working.Close()
	var calls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			fmt.Fprint(w, expired.Listener.Addr().String())
			return
		}
		fmt.Fprint(w, working.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	config := trustedTestConfig(upstream)
	config.HTTPHost = "127.0.0.1"
	config.LatencyLimit = 0
	config.proxyPool = pool
	selected, err := config.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	ip, port := testEndpoint(t, upstream)
	result := measure(Target{IP: ip, Port: port}, selected)
	if result.Status != http.StatusOK || result.OK {
		t.Fatalf("expected a valid trace exceeding the latency limit: %+v", result)
	}
	if got := calls.Load(); got != 2 {
		t.Fatalf("API called %d times, want 2", got)
	}
	if pool.unverified != 0 {
		t.Fatal("valid trace should verify replacement even when latency is too high")
	}
	selected.LatencyLimit = 1000
	if result := measure(Target{IP: ip, Port: port}, selected); !result.OK {
		t.Fatalf("measurement failed after replacement: %+v", result)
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
	// TLS 测试服务器不能同时提供明文 HTTP，因此使用独立的 HTTP 目标；两个目标共用同一代理。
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

func TestConcurrentIndeterminateChecksShareFlightAndBackoff(t *testing.T) {
	var healthConnects atomic.Int32
	firstStarted := make(chan struct{})
	var startOnce sync.Once
	release := make(chan struct{})
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Host == "127.0.0.1:443" {
			healthConnects.Add(1)
			startOnce.Do(func() { close(firstStarted) })
			<-release
		}
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			connection.Close()
		}
	}))
	defer proxyServer.Close()
	pool, err := newProxyPool(proxyServer.Listener.Addr().String(), "")
	if err != nil {
		t.Fatal(err)
	}
	base := defaults()
	base.HTTPHost = "127.0.0.1"
	base.proxyPool = pool

	const workers = 16
	var wg sync.WaitGroup
	errs := make(chan error, workers)
	// 先启动一个请求，确保它进入复查流程后再并发加入其余请求。
	firstCfg, err := base.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		_, err := firstCfg.recoverProxy(context.Background(), true)
		errs <- err
	}()
	select {
	case <-firstStarted:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("首个代理复查未启动")
	}
	for i := 1; i < workers; i++ {
		cfg, err := base.withProxy(context.Background())
		if err != nil {
			close(release)
			t.Fatal(err)
		}
		wg.Add(1)
		go func(c Config) {
			defer wg.Done()
			_, err := c.recoverProxy(context.Background(), true)
			errs <- err
		}(cfg)
	}
	// 给并发等待者留出加入同一个复查任务的时间。
	time.Sleep(100 * time.Millisecond)
	close(release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err == nil {
			t.Fatal("预期返回不明确错误")
		}
	}
	if got := healthConnects.Load(); got != 2 {
		t.Fatalf("并发复查连接次数 = %d，预期合并为 2 次", got)
	}
	// 退避窗口内再次调用应直接返回缓存错误，不触发新一轮复查。
	followUpCfg, err := base.withProxy(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	startedAt := time.Now()
	if _, err := followUpCfg.recoverProxy(context.Background(), true); err == nil {
		t.Fatal("预期命中退避缓存并返回错误")
	}
	if time.Since(startedAt) > 200*time.Millisecond {
		t.Fatalf("退避缓存未立即返回，耗时 %s", time.Since(startedAt))
	}
	if got := healthConnects.Load(); got != 2 {
		t.Fatalf("退避窗口内触发了额外复查，总连接次数 = %d", got)
	}
}

func TestRecoveryWaiterCancellationDoesNotBlockOrAbortSharedFlight(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			connection.Close()
		}
	}))
	defer proxyServer.Close()
	pool, err := newProxyPool(proxyServer.Listener.Addr().String(), "")
	if err != nil {
		t.Fatal(err)
	}
	base := defaults()
	base.HTTPHost = "127.0.0.1"
	base.proxyPool = pool

	ctx1, cancel1 := context.WithCancel(context.Background())
	cfg1, _ := base.withProxy(context.Background())
	done1 := make(chan error, 1)
	go func() {
		_, err := cfg1.recoverProxy(ctx1, true)
		done1 <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("复查未启动")
	}
	cfg2, _ := base.withProxy(context.Background())
	done2 := make(chan error, 1)
	go func() {
		_, err := cfg2.recoverProxy(context.Background(), true)
		done2 <- err
	}()
	// 确保第二个等待者已加入共享复查。
	time.Sleep(50 * time.Millisecond)
	cancel1()
	select {
	case err := <-done1:
		if err != context.Canceled {
			close(release)
			t.Fatalf("已取消等待者返回 %v，预期 context.Canceled", err)
		}
	case <-time.After(time.Second):
		close(release)
		t.Fatal("已取消等待者未立即返回")
	}
	close(release)
	select {
	case err := <-done2:
		if err == nil || err == context.Canceled {
			t.Fatalf("未取消等待者应收到共享复查结果，实际返回 %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("未取消等待者未完成")
	}
}

func TestRecoveryAuthFailureBypassesIndeterminateBackoffOnly(t *testing.T) {
	var returnAuthFail atomic.Bool
	var healthConnects atomic.Int32
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		healthConnects.Add(1)
		if returnAuthFail.Load() {
			w.WriteHeader(providerProxyAuthFailed435)
			return
		}
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			connection.Close()
		}
	}))
	defer proxyServer.Close()
	working := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connection, _, err := w.(http.Hijacker).Hijack()
		if err == nil {
			defer connection.Close()
			_, _ = io.WriteString(connection, "HTTP/1.1 200 Connection Established\r\n\r\n")
		}
	}))
	defer working.Close()
	var apiCalls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if apiCalls.Add(1) == 1 {
			fmt.Fprint(w, proxyServer.Listener.Addr().String())
			return
		}
		fmt.Fprint(w, working.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	base := defaults()
	base.HTTPHost = "127.0.0.1"
	base.proxyPool = pool

	cfg, _ := base.withProxy(context.Background())
	// 先触发一次不明确失败，写入退避缓存。
	if _, err := cfg.recoverProxyForFailure(context.Background(), true, false); err == nil {
		t.Fatal("预期返回不明确错误")
	}
	if apiCalls.Load() != 1 || healthConnects.Load() != 2 {
		t.Fatalf("apiCalls=%d healthConnects=%d，预期 1 和 2", apiCalls.Load(), healthConnects.Load())
	}
	// 非认证失败在退避窗口内不应重新复查。
	if _, err := cfg.recoverProxyForFailure(context.Background(), true, false); err == nil {
		t.Fatal("预期命中退避缓存")
	}
	if healthConnects.Load() != 2 {
		t.Fatalf("非认证失败不应绕过退避缓存，healthConnects=%d", healthConnects.Load())
	}
	// 显式认证失败 435 应绕过不明确退避并立刻完成更换。
	returnAuthFail.Store(true)
	replaced, err := cfg.recoverProxyForFailure(context.Background(), false, true)
	if err != nil || !replaced {
		t.Fatalf("预期显式 435 触发更换，实际 replaced=%v err=%v", replaced, err)
	}
	if apiCalls.Load() != 2 {
		t.Fatalf("API 调用次数 = %d，预期 2", apiCalls.Load())
	}
}

func TestUnverifiedProxyBackoffPreventsRepeatedHealthChecks(t *testing.T) {
	var connects atomic.Int32
	proxyServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		connects.Add(1)
		w.WriteHeader(providerProxyAuthFailed436)
	}))
	defer proxyServer.Close()
	var apiCalls atomic.Int32
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		apiCalls.Add(1)
		fmt.Fprint(w, proxyServer.Listener.Addr().String())
	}))
	defer api.Close()
	pool, err := newProxyPool("", api.URL)
	if err != nil {
		t.Fatal(err)
	}
	base := defaults()
	base.HTTPHost = "127.0.0.1"
	base.proxyPool = pool

	// 第 1 代失败后更换为未验证的第 2 代。
	cfg1, _ := base.withProxy(context.Background())
	if _, err := cfg1.recoverProxyForFailure(context.Background(), false, true); err != nil {
		t.Fatalf("首次更换失败: %v", err)
	}
	connectsAfterFirst := connects.Load()
	// 第 2 代未验证且返回 436，首次失败会写入不可绕过的退避缓存。
	cfg2, _ := base.withProxy(context.Background())
	if _, err := cfg2.recoverProxyForFailure(context.Background(), false, true); err == nil {
		t.Fatal("预期未验证代理阻止继续提取")
	}
	connectsAfterUnverified := connects.Load()
	if connectsAfterUnverified != connectsAfterFirst+2 {
		t.Fatalf("预期对未验证代理执行 2 次复查，实际增加 %d 次", connectsAfterUnverified-connectsAfterFirst)
	}
	// 退避窗口内再次遇到 436 也不应重复排队复查。
	for i := 0; i < 5; i++ {
		cfg, _ := base.withProxy(context.Background())
		if _, err := cfg.recoverProxyForFailure(context.Background(), false, true); err == nil {
			t.Fatal("预期退避窗口内直接返回错误")
		}
	}
	if connects.Load() != connectsAfterUnverified {
		t.Fatalf("未验证退避期间触发了额外复查: %d -> %d", connectsAfterUnverified, connects.Load())
	}
	if apiCalls.Load() != 2 {
		t.Fatalf("API 调用次数 = %d，预期 2", apiCalls.Load())
	}
}
