package main

import (
	"context"
	"errors"
	"math"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestDownloadContinuesAcrossCompletedResponses(t *testing.T) {
	var requests atomic.Int32
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		requests.Add(1)
		select {
		case <-r.Context().Done():
			return
		case <-time.After(20 * time.Millisecond):
		}
		_, _ = w.Write(make([]byte, 4096))
	}))
	defer server.Close()
	host, portText, err := net.SplitHostPort(server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	result, err := measureDownload(context.Background(), measurementRequest{IP: host, Port: port, DurationMs: 150}, trustedTestConfig(server))
	if err != nil {
		t.Fatal(err)
	}
	if !result.OK || requests.Load() < 2 || result.Bytes <= 4096 || result.DurationMs < 140 {
		t.Fatalf("expected continuous sampling, requests=%d result=%+v", requests.Load(), result)
	}
}

func TestDownloadStopsWhenClientCancels(t *testing.T) {
	started := make(chan struct{})
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write([]byte("data"))
		w.(http.Flusher).Flush()
		close(started)
		<-r.Context().Done()
	}))
	defer server.Close()
	host, portText, err := net.SplitHostPort(server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	done := make(chan error, 1)
	go func() {
		_, err := measureDownload(ctx, measurementRequest{IP: host, Port: port, DurationMs: 5000}, trustedTestConfig(server))
		done <- err
	}()
	select {
	case <-started:
	case <-time.After(3 * time.Second):
		t.Fatal("download did not start")
	}
	cancel()
	select {
	case err := <-done:
		if !errors.Is(err, context.Canceled) {
			t.Fatalf("expected canceled, got %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("download did not stop")
	}
}

func TestDownloadMeasuresStreamAndStops(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/octet-stream")
		if r.URL.Path != "/__down" {
			t.Errorf("unexpected path %q", r.URL.Path)
		}
		chunk := make([]byte, 4096)
		for i := 0; i < 50; i++ {
			if _, err := w.Write(chunk); err != nil {
				return
			}
			w.(http.Flusher).Flush()
			select {
			case <-r.Context().Done():
				return
			case <-time.After(20 * time.Millisecond):
			}
		}
	}))
	defer server.Close()
	host, portText, err := net.SplitHostPort(server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(portText)
	if err != nil {
		t.Fatal(err)
	}
	result, err := measureDownload(context.Background(), measurementRequest{IP: host, Port: port, DurationMs: 150}, trustedTestConfig(server))
	if err != nil {
		t.Fatal(err)
	}
	if !result.OK || result.Bytes <= 0 || result.DownloadSpeedMBps <= 0 || result.DurationMs < 100 || result.DurationMs > 1000 {
		t.Fatalf("unexpected result: %+v", result)
	}
	want := float64(result.Bytes) / (result.DurationMs / 1000) / 1_000_000
	if math.Abs(result.DownloadSpeedMBps-want) > 1e-12*math.Max(1, math.Abs(want)) {
		t.Fatalf("speed %v, expected %v", result.DownloadSpeedMBps, want)
	}
}

func TestDownloadEndpointRejectsInvalidTarget(t *testing.T) {
	s := &Server{cfg: defaults()}
	r := httptest.NewRecorder()
	s.ServeHTTP(r, httptest.NewRequest(http.MethodPost, "/download", strings.NewReader(`{"ip":"example.com","port":443}`)))
	if r.Code != http.StatusBadRequest {
		t.Fatalf("got %d: %s", r.Code, r.Body.String())
	}
}
