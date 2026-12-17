package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"fmt"
	"io"
	"math"
	"net"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"
)

func measure(t Target, c Config) Result {
	return measureContext(context.Background(), t, c)
}

func measureContext(ctx context.Context, t Target, c Config) Result {
	r := Result{IP: t.IP, Host: t.Host, Port: t.Port, TCPMs: -1, TLSMs: -1, HTTPMs: -1, Latency: -1, TS: time.Now().UnixMilli()}
	if c.Debug {
		startedAt := time.Now()
		defer func() {
			debugf(c, "延迟测试 ip=%q port=%d samples_ms=%v tcp_ms=%d tls_ms=%d http_ms=%d status=%d colo=%q ok=%t error=%q elapsed=%s",
				r.IP, r.Port, r.TCPSamplesMs, r.TCPMs, r.TLSMs, r.HTTPMs, r.Status, r.Colo, r.OK, r.Error, time.Since(startedAt).Round(time.Millisecond))
		}()
	}
	fail := func(e error) Result { r.Error = e.Error(); return r }
	timeout := time.Duration(c.TimeoutMs) * time.Millisecond
	address := net.JoinHostPort(strings.Trim(t.IP, "[]"), strconv.Itoa(t.Port))
	var conn net.Conn
	var start time.Time
	dialer := net.Dialer{Timeout: timeout}
	for i := 0; i < 3; i++ {
		start = time.Now()
		var e error
		conn, e = dialer.DialContext(ctx, "tcp", address)
		if e != nil {
			return fail(fmt.Errorf("TCP probe %d/3: %w", i+1, e))
		}
		ms := int64(math.Round(float64(time.Since(start)) / float64(time.Millisecond)))
		if ms < 1 {
			ms = 1
		}
		r.TCPSamplesMs = append(r.TCPSamplesMs, ms)
		if i < 2 {
			conn.Close()
		}
	}
	defer conn.Close()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			conn.Close()
		case <-done:
		}
	}()
	ordered := append([]int64(nil), r.TCPSamplesMs...)
	sort.Slice(ordered, func(i, j int) bool { return ordered[i] < ordered[j] })
	r.TCPMs = ordered[1]
	r.Latency = r.TCPMs
	// TLS and HTTP times remain cumulative from the third connection's start.
	elapsed := func() int64 { return int64(math.Round(float64(time.Since(start)) / float64(time.Millisecond))) }
	_ = conn.SetDeadline(time.Now().Add(timeout))
	tc := tls.Client(conn, tlsConfig(c))
	if e := tc.Handshake(); e != nil {
		return fail(fmt.Errorf("TLS 握手或证书验证失败: %w", e))
	}
	defer tc.Close()
	r.TLSMs = elapsed()
	_ = tc.SetDeadline(time.Now().Add(timeout))
	req, e := http.NewRequest("GET", "https://"+c.HTTPHost+c.TracePath+"?_t="+strconv.FormatInt(time.Now().UnixMilli(), 10), nil)
	if e != nil {
		return fail(e)
	}
	req.Host = c.HTTPHost
	req.Header.Set("User-Agent", "kgcfip-agent/"+version)
	req.Header.Set("Accept", "*/*")
	req.Close = true
	if e = req.Write(tc); e != nil {
		return fail(e)
	}
	reader := bufio.NewReader(tc)
	if _, e = reader.Peek(1); e != nil {
		return fail(e)
	}
	r.HTTPMs = elapsed()
	resp, e := http.ReadResponse(reader, req)
	if e != nil {
		return fail(e)
	}
	defer resp.Body.Close()
	r.Status = resp.StatusCode
	if r.Status != 200 {
		r.Error = fmt.Sprintf("HTTP %d", r.Status)
		return r
	}
	body, e := io.ReadAll(io.LimitReader(resp.Body, 1024*1024))
	if e != nil {
		return fail(e)
	}
	fields := make(map[string]string)
	for _, line := range strings.Split(string(body), "\n") {
		k, v, found := strings.Cut(line, "=")
		if found {
			fields[strings.TrimSpace(k)] = strings.TrimSpace(v)
		}
	}
	colo := fields["colo"]
	validColo := len(colo) == 3
	for _, ch := range colo {
		if ch < 'A' || ch > 'Z' {
			validColo = false
			break
		}
	}
	if !strings.EqualFold(fields["h"], c.HTTPHost) || net.ParseIP(fields["ip"]) == nil || !validColo {
		return fail(fmt.Errorf("无效的 Cloudflare trace 响应：缺少或错误的域名、IP 或机房信息"))
	}
	r.Colo, r.Loc = colo, fields["loc"]
	r.OK = r.Latency > 0 && r.Latency <= int64(c.LatencyLimit)
	return r
}
