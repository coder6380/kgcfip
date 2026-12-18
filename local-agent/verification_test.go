package main

import (
	"context"
	"crypto/sha1"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"testing"
)

const testTraceResponse = "fl=test\nh=speed.cloudflare.com\nip=192.0.2.1\ncolo=HKG\nloc=HK\n"

func trustedTestConfig(server *httptest.Server) Config {
	cfg := defaults()
	cfg.SNI = "127.0.0.1"
	cfg.wsHost = "127.0.0.1"
	cfg.rootCAs = x509.NewCertPool()
	cfg.rootCAs.AddCert(server.Certificate())
	return cfg
}

func handleTestWebSocket(w http.ResponseWriter, r *http.Request) bool {
	if r.Header.Get("Upgrade") != "websocket" {
		return false
	}
	hash := sha1.Sum([]byte(r.Header.Get("Sec-WebSocket-Key") + websocketGUID))
	w.Header().Set("Connection", "Upgrade")
	w.Header().Set("Upgrade", "websocket")
	w.Header().Set("Sec-WebSocket-Accept", base64.StdEncoding.EncodeToString(hash[:]))
	w.WriteHeader(http.StatusSwitchingProtocols)
	return true
}

func testEndpoint(t *testing.T, server *httptest.Server) (string, int) {
	t.Helper()
	host, text, err := net.SplitHostPort(server.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}
	port, err := strconv.Atoi(text)
	if err != nil {
		t.Fatal(err)
	}
	return host, port
}

func TestRejectUntrustedCertificate(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, "fl=test\nh=speed.cloudflare.com\nip=192.0.2.1\ncolo=HKG\nloc=CN\n")
	}))
	defer server.Close()
	host, port := testEndpoint(t, server)
	result := measure(Target{IP: host, Port: port}, defaults())
	if result.OK || result.Error == "" {
		t.Fatalf("untrusted certificate was accepted: %+v", result)
	}
}

func TestRejectCertificateForWrongHostname(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, testTraceResponse)
	}))
	defer server.Close()
	host, port := testEndpoint(t, server)
	cfg := trustedTestConfig(server)
	cfg.SNI = "speed.cloudflare.com"
	result := measure(Target{IP: host, Port: port}, cfg)
	if result.OK || result.Error == "" {
		t.Fatalf("wrong hostname was accepted: %+v", result)
	}
}

func TestRejectHTMLDownload(t *testing.T) {
	server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprint(w, "<html>ordinary website</html>")
	}))
	defer server.Close()
	host, port := testEndpoint(t, server)
	result, err := measureDownload(context.Background(), measurementRequest{IP: host, Port: port, DurationMs: 100}, trustedTestConfig(server))
	if err == nil || result.OK {
		t.Fatalf("HTML response was accepted as download: %+v, %v", result, err)
	}
}

func TestRejectHTMLAndIncompleteTrace(t *testing.T) {
	tests := []struct{ name, body string }{
		{"HTML", "<html>ordinary website</html>"},
		{"missing colo", "h=speed.cloudflare.com\nip=192.0.2.1\n"},
		{"invalid colo", "h=speed.cloudflare.com\nip=192.0.2.1\ncolo=123\n"},
		{"wrong host", "h=other.example\nip=192.0.2.1\ncolo=HKG\n"},
		{"invalid visitor IP", "h=speed.cloudflare.com\nip=invalid\ncolo=HKG\n"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			server := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Cf-Ray", "fake-HKG")
				fmt.Fprint(w, tt.body)
			}))
			defer server.Close()
			host, port := testEndpoint(t, server)
			result := measure(Target{IP: host, Port: port}, trustedTestConfig(server))
			if result.OK || result.Error == "" || result.Colo != "" {
				t.Fatalf("invalid response was accepted: %+v", result)
			}
		})
	}
}
