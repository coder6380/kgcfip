package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"errors"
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

func measure(target Target, config Config) Result {
	return measureContext(context.Background(), target, config)
}

func measureContext(ctx context.Context, target Target, config Config) Result {
	result := measureAttempt(ctx, target, config)
	if result.Error == "" || result.proxyFailure || config.proxyPool == nil || config.proxy == nil || ctx.Err() != nil {
		return result
	}
	replaced, err := config.recoverProxy(ctx, true)
	if err != nil {
		result.Error = fmt.Sprintf("%s；代理检查或更换失败: %v", result.Error, err)
		result.proxyFailure = true
		return result
	}
	if replaced {
		return measureAttempt(ctx, target, config)
	}
	return result
}

func measureAttempt(ctx context.Context, target Target, config Config) Result {
	result := Result{IP: target.IP, Host: target.Host, Port: target.Port, TCPMs: -1, TLSMs: -1, HTTPMs: -1, Latency: -1, TS: time.Now().UnixMilli()}
	if config.Debug {
		startedAt := time.Now()
		defer func() {
			debugf(config, "延迟测试 | IP：%s | 端口：%d | TCP样本：%v毫秒 | TCP：%d毫秒 | TLS：%d毫秒 | HTTP：%d毫秒 | 状态码：%d | 机房：%s | 通过：%s | 错误：%s | 耗时：%s",
				result.IP, result.Port, result.TCPSamplesMs, result.TCPMs, result.TLSMs, result.HTTPMs, result.Status, result.Colo, yesNo(result.OK), logErrorText(result.Error), time.Since(startedAt).Round(time.Millisecond))
		}()
	}
	fail := func(err error) Result {
		result.Error = err.Error()
		var recoveryError *proxyRecoveryError
		result.proxyFailure = errors.As(err, &recoveryError)
		return result
	}
	timeout := time.Duration(config.TimeoutMs) * time.Millisecond
	address := net.JoinHostPort(strings.Trim(target.IP, "[]"), strconv.Itoa(target.Port))
	var connection net.Conn
	var connectionStartedAt time.Time
	for i := 0; i < 3; i++ {
		connectionStartedAt = time.Now()
		var err error
		connection, err = config.dial(ctx, address, timeout)
		if err != nil {
			return fail(fmt.Errorf("TCP 探测 %d/3 失败: %w", i+1, err))
		}
		elapsedMilliseconds := int64(math.Round(float64(time.Since(connectionStartedAt)) / float64(time.Millisecond)))
		if elapsedMilliseconds < 1 {
			elapsedMilliseconds = 1
		}
		result.TCPSamplesMs = append(result.TCPSamplesMs, elapsedMilliseconds)
		if i < 2 {
			connection.Close()
		}
	}
	defer connection.Close()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			connection.Close()
		case <-done:
		}
	}()
	sortedSamples := append([]int64(nil), result.TCPSamplesMs...)
	sort.Slice(sortedSamples, func(i, j int) bool { return sortedSamples[i] < sortedSamples[j] })
	result.TCPMs = sortedSamples[1]
	result.Latency = result.TCPMs
	// TLS 和 HTTP 耗时均从第三次 TCP 连接开始累计。
	elapsed := func() int64 {
		return int64(math.Round(float64(time.Since(connectionStartedAt)) / float64(time.Millisecond)))
	}
	_ = connection.SetDeadline(time.Now().Add(timeout))
	tlsConnection := tls.Client(connection, tlsConfig(config))
	if err := tlsConnection.Handshake(); err != nil {
		return fail(fmt.Errorf("TLS 握手或证书验证失败: %w", err))
	}
	defer tlsConnection.Close()
	result.TLSMs = elapsed()
	_ = tlsConnection.SetDeadline(time.Now().Add(timeout))
	request, err := http.NewRequest("GET", "https://"+config.HTTPHost+config.TracePath+"?_t="+strconv.FormatInt(time.Now().UnixMilli(), 10), nil)
	if err != nil {
		return fail(err)
	}
	request.Host = config.HTTPHost
	request.Header.Set("User-Agent", "kgcfip-agent/"+version)
	request.Header.Set("Accept", "*/*")
	request.Close = true
	if err = request.Write(tlsConnection); err != nil {
		return fail(err)
	}
	reader := bufio.NewReader(tlsConnection)
	if _, err = reader.Peek(1); err != nil {
		return fail(err)
	}
	result.HTTPMs = elapsed()
	if result.HTTPMs < 1 {
		result.HTTPMs = 1
	}
	response, err := http.ReadResponse(reader, request)
	if err != nil {
		return fail(err)
	}
	defer response.Body.Close()
	result.Status = response.StatusCode
	if result.Status != 200 {
		result.Error = fmt.Sprintf("HTTP %d", result.Status)
		return result
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 1024*1024))
	if err != nil {
		return fail(err)
	}
	fields := make(map[string]string)
	for _, line := range strings.Split(string(body), "\n") {
		key, value, found := strings.Cut(line, "=")
		if found {
			fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
		}
	}
	colo := fields["colo"]
	validColo := len(colo) == 3
	for _, character := range colo {
		if character < 'A' || character > 'Z' {
			validColo = false
			break
		}
	}
	if !strings.EqualFold(fields["h"], config.HTTPHost) || net.ParseIP(fields["ip"]) == nil || !validColo {
		return fail(fmt.Errorf("无效的 Cloudflare trace 响应：缺少或错误的域名、IP 或机房信息"))
	}
	result.Colo, result.Loc = colo, fields["loc"]
	// Cloudflare trace 已验证，代理可用性不受目标延迟筛选结果影响。
	config.markProxyHealthy()
	if result.Latency > int64(config.LatencyLimit) {
		return result
	}
	if err := checkWebSocket(ctx, target, config); err != nil {
		return fail(fmt.Errorf("WebSocket 检查失败: %w", err))
	}
	result.OK = result.Latency > 0 && result.Latency <= int64(config.LatencyLimit)
	if result.OK {
		config.markProxyHealthy()
	}
	return result
}
