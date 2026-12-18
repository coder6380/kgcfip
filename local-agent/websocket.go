package main

import (
	"bufio"
	"context"
	"crypto/rand"
	"crypto/sha1"
	"crypto/tls"
	"encoding/base64"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

const websocketTestHost = "edt2.pages.dev"
const websocketGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

// checkWebSocket 通过指定代理连接目标 IP，验证 WebSocket 握手。
func checkWebSocket(ctx context.Context, target Target, config Config) error {
	host := config.wsHost
	if host == "" {
		host = websocketTestHost
	}
	timeout := time.Duration(config.TimeoutMs) * time.Millisecond
	address := net.JoinHostPort(strings.Trim(target.IP, "[]"), strconv.Itoa(target.Port))
	connection, err := config.dial(ctx, address, timeout)
	if err != nil {
		return fmt.Errorf("连接失败: %w", err)
	}
	defer connection.Close()
	_ = connection.SetDeadline(time.Now().Add(timeout))
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			connection.Close()
		case <-done:
		}
	}()
	tlsSettings := tlsConfig(config)
	tlsSettings.ServerName = host
	tlsConnection := tls.Client(connection, tlsSettings)
	if err := tlsConnection.HandshakeContext(ctx); err != nil {
		return fmt.Errorf("TLS 握手失败: %w", err)
	}
	var nonce [16]byte
	if _, err := rand.Read(nonce[:]); err != nil {
		return fmt.Errorf("生成握手密钥失败: %w", err)
	}
	key := base64.StdEncoding.EncodeToString(nonce[:])
	requestURL := &url.URL{Scheme: "https", Host: host, Path: "/"}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, requestURL.String(), nil)
	if err != nil {
		return err
	}
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "websocket")
	request.Header.Set("Sec-WebSocket-Version", "13")
	request.Header.Set("Sec-WebSocket-Key", key)
	if err := request.Write(tlsConnection); err != nil {
		return fmt.Errorf("发送握手失败: %w", err)
	}
	response, err := http.ReadResponse(bufio.NewReader(tlsConnection), request)
	if err != nil {
		return fmt.Errorf("读取握手响应失败: %w", err)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusSwitchingProtocols {
		return fmt.Errorf("测试服务返回 HTTP %d", response.StatusCode)
	}
	hash := sha1.Sum([]byte(key + websocketGUID))
	expected := base64.StdEncoding.EncodeToString(hash[:])
	if !strings.EqualFold(response.Header.Get("Upgrade"), "websocket") ||
		!headerContainsToken(response.Header.Values("Connection"), "upgrade") ||
		response.Header.Get("Sec-WebSocket-Accept") != expected {
		return fmt.Errorf("测试服务返回无效的握手响应")
	}
	debugf(config, "WebSocket 握手成功 | 目标 %s | HTTP 101", address)
	return nil
}

func headerContainsToken(values []string, token string) bool {
	for _, value := range values {
		for _, part := range strings.Split(value, ",") {
			if strings.EqualFold(strings.TrimSpace(part), token) {
				return true
			}
		}
	}
	return false
}
