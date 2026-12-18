package main

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestWebSocketHandshakeAndFailures(t *testing.T) {
	for _, mode := range []string{"valid", "forbidden", "invalid-accept"} {
		t.Run(mode, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Upgrade") != "websocket" {
					fmt.Fprint(w, testTraceResponse)
					return
				}
				if r.URL.Path != "/" {
					t.Errorf("unexpected target path %q", r.URL.Path)
				}
				switch mode {
				case "valid":
					handleTestWebSocket(w, r)
				case "forbidden":
					w.WriteHeader(http.StatusForbidden)
				case "invalid-accept":
					w.Header().Set("Connection", "Upgrade")
					w.Header().Set("Upgrade", "websocket")
					w.Header().Set("Sec-WebSocket-Accept", "incorrect")
					w.WriteHeader(http.StatusSwitchingProtocols)
				}
			}))
			defer server.Close()
			ip, port := testEndpoint(t, server)
			config := trustedTestConfig(server)
			result := measureContext(context.Background(), Target{IP: ip, Port: port}, config)
			if mode == "valid" && (!result.OK || result.Error != "") {
				t.Fatalf("valid upgrade rejected: %+v", result)
			}
			if mode != "valid" && (result.OK || !strings.Contains(result.Error, "WebSocket")) {
				t.Fatalf("invalid upgrade accepted: %+v", result)
			}
		})
	}
}

func TestWebSocketUsesRootPath(t *testing.T) {
	var path string
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path = r.URL.Path
		handleTestWebSocket(w, r)
	}))
	defer server.Close()
	ip, port := testEndpoint(t, server)
	if err := checkWebSocket(context.Background(), Target{IP: ip, Port: port}, trustedTestConfig(server)); err != nil {
		t.Fatal(err)
	}
	if path != "/" {
		t.Fatalf("path = %q, want /", path)
	}
}
