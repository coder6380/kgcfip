package main

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"
)

func TestLatencyEndpointDoesNotReplaceScanState(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		fmt.Fprint(w, testTraceResponse)
	}))
	defer upstream.Close()
	host, port, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{cfg: trustedTestConfig(upstream)}
	s.state.TaskID = "existing-task"
	res := httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest("POST", "/latency", strings.NewReader(fmt.Sprintf(`{"ip":%q,"port":%s}`, host, port))))
	var result Result
	if err := json.Unmarshal(res.Body.Bytes(), &result); err != nil {
		t.Fatal(err)
	}
	if res.Code != http.StatusOK || !result.OK || result.Latency != result.TCPMs || len(result.TCPSamplesMs) != 3 || result.Colo != "HKG" {
		t.Fatalf("unexpected result %d: %s", res.Code, res.Body.String())
	}
	if s.state.TaskID != "existing-task" || s.state.Running {
		t.Fatal("retest changed scan state")
	}
}

func TestLatencyCancellationClosesInFlightRequest(t *testing.T) {
	started := make(chan struct{})
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-r.Context().Done()
	}))
	defer upstream.Close()
	host, portText, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan Result, 1)
	go func() {
		done <- measureContext(ctx, Target{IP: host, Host: host, Port: port}, trustedTestConfig(upstream))
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("request did not start")
	}
	cancel()
	select {
	case result := <-done:
		if result.OK {
			t.Fatalf("canceled result: %+v", result)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("request did not stop")
	}
}

func TestLatencyUsesTCPMedianAndStillValidatesHTTP(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		time.Sleep(300 * time.Millisecond)
		fmt.Fprint(w, testTraceResponse)
	}))
	defer upstream.Close()
	host, portText, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	cfg := trustedTestConfig(upstream)
	cfg.LatencyLimit = 200
	r := measure(Target{IP: host, Host: host, Port: port}, cfg)
	if len(r.TCPSamplesMs) != 3 {
		t.Fatalf("expected three samples: %+v", r)
	}
	samples := append([]int64(nil), r.TCPSamplesMs...)
	sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
	if r.Latency != samples[1] || r.TCPMs != samples[1] || r.HTTPMs < 300 || !r.OK {
		t.Fatalf("expected TCP median to pass despite slow HTTP response: %+v", r)
	}
}

func TestLatencyRejectsFailedHTTPS(t *testing.T) {
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(http.StatusForbidden) }))
	defer upstream.Close()
	host, portText, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	r := measure(Target{IP: host, Host: host, Port: port}, trustedTestConfig(upstream))
	if r.OK || r.Status != http.StatusForbidden || len(r.TCPSamplesMs) != 3 {
		t.Fatalf("unexpected result: %+v", r)
	}
}

func TestScanAndProgress(t *testing.T) {
	upstream := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		if r.URL.Path != "/cdn-cgi/trace" {
			t.Errorf("unexpected path %s", r.URL.Path)
		}
		time.Sleep(5 * time.Millisecond)
		fmt.Fprint(w, testTraceResponse)
	}))
	upstream.TLS = &tls.Config{NextProtos: []string{"http/1.1"}}
	upstream.StartTLS()
	defer upstream.Close()
	host, port, _ := net.SplitHostPort(upstream.Listener.Addr().String())
	s := &Server{cfg: trustedTestConfig(upstream)}
	body := fmt.Sprintf(`{"targets":[{"ip":%q,"host":"example.test","port":%s}]}`, host, port)
	req := httptest.NewRequest("POST", "/scan", strings.NewReader(body))
	req.Header.Set("Origin", "https://example.test")
	res := httptest.NewRecorder()
	s.ServeHTTP(res, req)
	if res.Code != 200 || res.Header().Get("Access-Control-Allow-Origin") != "https://example.test" {
		t.Fatalf("scan: %d %s", res.Code, res.Body.String())
	}
	deadline := time.Now().Add(3 * time.Second)
	for {
		s.state.Lock()
		running := s.state.Running
		s.state.Unlock()
		if !running {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("scan timed out")
		}
		time.Sleep(time.Millisecond)
	}
	res = httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest("GET", "/progress?since=0", nil))
	var got struct {
		Done    int      `json:"done"`
		Results []Result `json:"results"`
	}
	if err := json.Unmarshal(res.Body.Bytes(), &got); err != nil {
		t.Fatal(err)
	}
	if got.Done != 1 || len(got.Results) != 1 || !got.Results[0].OK || got.Results[0].Colo != "HKG" || got.Results[0].Host != "example.test" {
		t.Fatalf("unexpected progress: %s", res.Body.String())
	}
	res = httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest("GET", "/progress?since=1", nil))
	if !strings.Contains(res.Body.String(), `"results":[]`) {
		t.Fatal(res.Body.String())
	}
}
func TestValidationAndStop(t *testing.T) {
	s := &Server{cfg: defaults()}
	res := httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest("POST", "/scan", strings.NewReader(`{"ips":["127.0.0.1"],"port":99999}`)))
	if res.Code != 400 {
		t.Fatal(res.Body.String())
	}
	res = httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest("POST", "/stop", nil))
	if !strings.Contains(res.Body.String(), `"stopped":false`) {
		t.Fatal(res.Body.String())
	}
}

func TestNumericStringCompatibility(t *testing.T) {
	var p Payload
	if err := json.Unmarshal([]byte(`{"targets":[{"ip":"127.0.0.1","port":"8443"}],"threads":"16","timeoutMs":"2000","latencyLimit":"500"}`), &p); err != nil {
		t.Fatal(err)
	}
	targets := normalize(p, defaults().Port)
	if p.Threads != 16 || p.TimeoutMs != 2000 || p.LatencyLimit != 500 || len(targets) != 1 || targets[0].Port != 8443 {
		t.Fatalf("unexpected payload: %+v, targets: %+v", p, targets)
	}
}
func TestRejectTrailingJSON(t *testing.T) {
	s := &Server{cfg: defaults()}
	res := httptest.NewRecorder()
	s.ServeHTTP(res, httptest.NewRequest("POST", "/scan", strings.NewReader(`{"ips":["127.0.0.1"]} {}`)))
	if res.Code != 400 {
		t.Fatalf("got %d: %s", res.Code, res.Body.String())
	}
}

func TestConcurrentScanAndStop(t *testing.T) {
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		select {
		case started <- struct{}{}:
		default:
		}
		<-release
		fmt.Fprint(w, testTraceResponse)
	}))
	defer upstream.Close()
	host, port, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{cfg: trustedTestConfig(upstream)}
	body := fmt.Sprintf(`{"targets":[{"ip":%q,"host":"first","port":%s},{"ip":%q,"host":"second","port":%s}],"threads":1}`, host, port, host, port)
	post := func(path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		s.ServeHTTP(r, httptest.NewRequest("POST", path, strings.NewReader(body)))
		return r
	}
	if r := post("/scan", body); r.Code != 200 {
		t.Fatal(r.Body.String())
	}
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		close(release)
		t.Fatal("request did not start")
	}
	if r := post("/scan", body); r.Code != http.StatusConflict {
		close(release)
		t.Fatalf("expected conflict, got %d: %s", r.Code, r.Body.String())
	}
	if r := post("/stop", ""); !strings.Contains(r.Body.String(), `"stopped":true`) {
		close(release)
		t.Fatal(r.Body.String())
	}
	close(release)
	deadline := time.Now().Add(3 * time.Second)
	for {
		s.state.Lock()
		running, done, total := s.state.Running, s.state.Done, s.state.Total
		s.state.Unlock()
		if !running {
			if done != 1 || total != 2 {
				t.Fatalf("unexpected progress: %d/%d", done, total)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("stop did not finish")
		}
		time.Sleep(time.Millisecond)
	}
}

func TestScanPauseResumeAndStopWhilePaused(t *testing.T) {
	firstStarted := make(chan struct{}, 1)
	secondStarted := make(chan struct{}, 1)
	releaseFirst := make(chan struct{})
	var requests int
	upstream := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		requests++
		if requests == 1 {
			select {
			case firstStarted <- struct{}{}:
			default:
			}
			<-releaseFirst
		} else {
			select {
			case secondStarted <- struct{}{}:
			default:
			}
		}
		fmt.Fprint(w, testTraceResponse)
	}))
	defer upstream.Close()
	host, port, err := net.SplitHostPort(upstream.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	s := &Server{cfg: trustedTestConfig(upstream)}
	body := fmt.Sprintf(`{"targets":[{"ip":%q,"host":"first","port":%s},{"ip":%q,"host":"second","port":%s}],"threads":1}`, host, port, host, port)
	post := func(path, body string) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		s.ServeHTTP(r, httptest.NewRequest("POST", path, strings.NewReader(body)))
		return r
	}
	get := func(path string) *httptest.ResponseRecorder {
		r := httptest.NewRecorder()
		s.ServeHTTP(r, httptest.NewRequest("GET", path, nil))
		return r
	}
	if r := post("/scan", body); r.Code != 200 {
		t.Fatal(r.Body.String())
	}
	select {
	case <-firstStarted:
	case <-time.After(3 * time.Second):
		close(releaseFirst)
		t.Fatal("第一个目标未启动")
	}
	if r := post("/pause", ""); r.Code != 200 || !strings.Contains(r.Body.String(), `"paused":true`) {
		close(releaseFirst)
		t.Fatalf("暂停响应异常: %d %s", r.Code, r.Body.String())
	}
	if r := get("/status"); !strings.Contains(r.Body.String(), `"paused":true`) {
		close(releaseFirst)
		t.Fatalf("/status 未返回 paused:true: %s", r.Body.String())
	}
	if r := get("/progress?since=0"); !strings.Contains(r.Body.String(), `"paused":true`) {
		close(releaseFirst)
		t.Fatalf("/progress 未返回 paused:true: %s", r.Body.String())
	}
	close(releaseFirst)
	// 等待第一个目标完成，确认第二个目标在暂停期间不会启动。
	deadline := time.Now().Add(3 * time.Second)
	for {
		s.state.Lock()
		done := s.state.Done
		s.state.Unlock()
		if done >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("第一个目标未完成")
		}
		time.Sleep(5 * time.Millisecond)
	}
	select {
	case <-secondStarted:
		t.Fatal("暂停期间启动了第二个目标")
	case <-time.After(150 * time.Millisecond):
	}
	if r := post("/resume", ""); r.Code != 200 || !strings.Contains(r.Body.String(), `"resumed":true`) {
		t.Fatalf("继续响应异常: %d %s", r.Code, r.Body.String())
	}
	select {
	case <-secondStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("继续后第二个目标未启动")
	}
	deadline = time.Now().Add(3 * time.Second)
	for {
		s.state.Lock()
		running, paused, done := s.state.Running, s.state.Paused, s.state.Done
		s.state.Unlock()
		if !running {
			if paused || done != 2 {
				t.Fatalf("结束后状态异常: paused=%v done=%d", paused, done)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("扫描未完成")
		}
		time.Sleep(5 * time.Millisecond)
	}

	// 验证暂停状态下停止任务能立即唤醒并结束。
	firstStarted2 := make(chan struct{}, 1)
	releaseFirst2 := make(chan struct{})
	s2 := &Server{cfg: trustedTestConfig(upstream)}
	upstream.Config.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if handleTestWebSocket(w, r) {
			return
		}
		select {
		case firstStarted2 <- struct{}{}:
		default:
		}
		<-releaseFirst2
		fmt.Fprint(w, testTraceResponse)
	})
	rec := httptest.NewRecorder()
	s2.ServeHTTP(rec, httptest.NewRequest("POST", "/scan", strings.NewReader(body)))
	if rec.Code != 200 {
		t.Fatal(rec.Body.String())
	}
	select {
	case <-firstStarted2:
	case <-time.After(3 * time.Second):
		close(releaseFirst2)
		t.Fatal("第二轮第一个目标未启动")
	}
	rec = httptest.NewRecorder()
	s2.ServeHTTP(rec, httptest.NewRequest("POST", "/pause", nil))
	if !strings.Contains(rec.Body.String(), `"paused":true`) {
		close(releaseFirst2)
		t.Fatalf("第二轮暂停失败: %s", rec.Body.String())
	}
	close(releaseFirst2)
	deadline = time.Now().Add(3 * time.Second)
	for {
		s2.state.Lock()
		done := s2.state.Done
		s2.state.Unlock()
		if done >= 1 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("第二轮第一个目标未完成")
		}
		time.Sleep(5 * time.Millisecond)
	}
	rec = httptest.NewRecorder()
	s2.ServeHTTP(rec, httptest.NewRequest("POST", "/stop", nil))
	if !strings.Contains(rec.Body.String(), `"stopped":true`) {
		t.Fatalf("暂停期间停止失败: %s", rec.Body.String())
	}
	deadline = time.Now().Add(3 * time.Second)
	for {
		s2.state.Lock()
		running, paused, done := s2.state.Running, s2.state.Paused, s2.state.Done
		s2.state.Unlock()
		if !running {
			if paused || done != 1 {
				t.Fatalf("暂停后停止状态异常: paused=%v done=%d", paused, done)
			}
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("暂停状态下停止未能结束")
		}
		time.Sleep(5 * time.Millisecond)
	}
}
