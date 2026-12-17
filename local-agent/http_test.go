package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestStatusAndProgressBeforeScan(t *testing.T) {
	s := &Server{cfg: defaults()}
	for _, path := range []string{"/status", "/progress"} {
		req := httptest.NewRequest(http.MethodGet, path, nil)
		req.Header.Set("Origin", "https://example.test")
		res := httptest.NewRecorder()
		s.ServeHTTP(res, req)
		if res.Code != http.StatusOK || res.Header().Get("Access-Control-Allow-Origin") != "https://example.test" {
			t.Fatalf("%s: %d %s", path, res.Code, res.Body.String())
		}
		var data map[string]any
		if err := json.Unmarshal(res.Body.Bytes(), &data); err != nil {
			t.Fatal(err)
		}
		if data["ok"] != true || data["running"] != false {
			t.Fatalf("%s: %s", path, res.Body.String())
		}
		if path == "/status" && (data["service"] != "kgcfip-agent" || data["task"] != nil) {
			t.Fatal(res.Body.String())
		}
		if path == "/progress" {
			results, ok := data["results"].([]any)
			if !ok || len(results) != 0 || data["taskId"] != nil {
				t.Fatal(res.Body.String())
			}
		}
	}
}

func TestSingleTargetEndpointsRejectTrailingJSON(t *testing.T) {
	s := &Server{cfg: defaults()}
	for _, path := range []string{"/latency", "/download"} {
		res := httptest.NewRecorder()
		s.ServeHTTP(res, httptest.NewRequest(http.MethodPost, path, strings.NewReader(`{"ip":"127.0.0.1","port":443} {}`)))
		if res.Code != http.StatusBadRequest {
			t.Fatalf("%s: %d %s", path, res.Code, res.Body.String())
		}
	}
}

func TestPreflightPreservesPrivateNetworkHeaders(t *testing.T) {
	s := &Server{cfg: defaults()}
	req := httptest.NewRequest(http.MethodOptions, "/latency", nil)
	req.Header.Set("Origin", "https://example.test")
	res := httptest.NewRecorder()
	s.ServeHTTP(res, req)
	if res.Code != http.StatusNoContent || res.Header().Get("Access-Control-Allow-Private-Network") != "true" || res.Header().Get("Access-Control-Allow-Origin") != "https://example.test" {
		t.Fatalf("preflight: %d %v", res.Code, res.Header())
	}
}
