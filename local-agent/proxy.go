package main

import (
	"bufio"
	"context"
	"crypto/tls"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"golang.org/x/net/proxy"
)

type proxyEndpoint struct{ url *url.URL }
type proxyPool struct {
	mu           sync.Mutex
	address, api string
	entries      []proxyEndpoint
	refreshed    time.Time
	next         int
}

func newProxyPool(address, api string) (*proxyPool, error) {
	if api != "" {
		proxyURL, err := url.Parse(api)
		if err != nil || (proxyURL.Scheme != "http" && proxyURL.Scheme != "https") || proxyURL.Hostname() == "" || proxyURL.User != nil {
			return nil, errors.New("代理池 API 地址无效")
		}
	}
	pool := &proxyPool{address: address, api: api}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if err := pool.refresh(ctx); err != nil {
		return nil, err
	}
	return pool, nil
}

func parseProxyList(data []byte) ([]proxyEndpoint, error) {
	var values []string
	trimmed := strings.TrimSpace(string(data))
	if strings.HasPrefix(trimmed, "[") {
		if json.Unmarshal(data, &values) != nil {
			return nil, errors.New("代理列表 JSON 必须是字符串数组")
		}
	} else if strings.HasPrefix(trimmed, "{") {
		var object struct {
			Data    []string `json:"data"`
			Proxies []string `json:"proxies"`
		}
		if json.Unmarshal(data, &object) != nil {
			return nil, errors.New("代理池 API JSON 格式无效")
		}
		values = append(object.Data, object.Proxies...)
	} else {
		values = strings.FieldsFunc(trimmed, func(r rune) bool { return r == '\n' || r == '\r' || r == ',' })
	}
	result := make([]proxyEndpoint, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || strings.HasPrefix(value, "#") {
			continue
		}
		if !strings.Contains(value, "://") {
			value = "http://" + value
		}
		proxyURL, err := url.Parse(value)
		if err != nil || (proxyURL.Scheme != "http" && proxyURL.Scheme != "https" && proxyURL.Scheme != "socks5") || proxyURL.Hostname() == "" || proxyURL.Path != "" || proxyURL.RawQuery != "" || proxyURL.Fragment != "" {
			return nil, errors.New("代理地址格式无效；支持 http、https、socks5")
		}
		port, err := strconv.Atoi(proxyURL.Port())
		if err != nil || port < 1 || port > 65535 {
			return nil, errors.New("代理地址必须包含有效端口")
		}
		result = append(result, proxyEndpoint{url: proxyURL})
	}
	return result, nil
}

func (pool *proxyPool) refresh(ctx context.Context) error {
	var entries []proxyEndpoint
	add := func(data []byte) error {
		parsed, err := parseProxyList(data)
		if err != nil {
			return err
		}
		entries = append(entries, parsed...)
		return nil
	}
	if pool.address != "" {
		if err := add([]byte(pool.address)); err != nil {
			return err
		}
	}
	if pool.api != "" {
		request, _ := http.NewRequestWithContext(ctx, http.MethodGet, pool.api, nil)
		client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		response, err := client.Do(request)
		if err != nil {
			return errors.New("获取代理池 API 失败")
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			return fmt.Errorf("代理池 API 返回 HTTP %d", response.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(response.Body, 1024*1024+1))
		if err != nil || len(data) > 1024*1024 {
			return errors.New("读取代理池 API 失败或数据过大")
		}
		if err := add(data); err != nil {
			return err
		}
	}
	if len(entries) == 0 {
		return errors.New("代理池为空")
	}
	pool.entries, pool.refreshed = entries, time.Now()
	return nil
}

func (config Config) withProxy(ctx context.Context) (Config, error) {
	if config.proxyPool == nil {
		return config, nil
	}
	pool := config.proxyPool
	pool.mu.Lock()
	defer pool.mu.Unlock()
	if time.Since(pool.refreshed) >= time.Minute {
		if err := pool.refresh(ctx); err != nil {
			return config, err
		}
	}
	if len(pool.entries) == 0 {
		return config, errors.New("代理池为空")
	}
	entry := pool.entries[pool.next%len(pool.entries)]
	pool.next = (pool.next + 1) % len(pool.entries)
	config.proxy = &entry
	return config, nil
}

func (config Config) dial(parent context.Context, address string, timeout time.Duration) (net.Conn, error) {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	if config.proxy == nil {
		return (&net.Dialer{}).DialContext(ctx, "tcp", address)
	}
	proxyURL := config.proxy.url
	if proxyURL.Scheme == "socks5" {
		var auth *proxy.Auth
		if proxyURL.User != nil {
			password, _ := proxyURL.User.Password()
			auth = &proxy.Auth{User: proxyURL.User.Username(), Password: password}
		}
		dialer, err := proxy.SOCKS5("tcp", proxyURL.Host, auth, &net.Dialer{})
		if err != nil {
			return nil, errors.New("SOCKS5 代理初始化失败")
		}
		contextDialer, ok := dialer.(proxy.ContextDialer)
		if !ok {
			return nil, errors.New("SOCKS5 代理不支持取消")
		}
		connection, err := contextDialer.DialContext(ctx, "tcp", address)
		if err != nil {
			return nil, errors.New("SOCKS5 代理连接失败")
		}
		return connection, nil
	}
	connection, err := (&net.Dialer{}).DialContext(ctx, "tcp", proxyURL.Host)
	if err != nil {
		return nil, errors.New("代理连接失败")
	}
	done := make(chan struct{})
	exited := make(chan struct{})
	defer func() { close(done); <-exited }()
	rawConn := connection
	go func() {
		defer close(exited)
		select {
		case <-ctx.Done():
			_ = rawConn.Close()
		case <-done:
		}
	}()
	if deadline, ok := ctx.Deadline(); ok {
		_ = connection.SetDeadline(deadline)
	}
	if proxyURL.Scheme == "https" {
		tlsConn := tls.Client(connection, &tls.Config{ServerName: proxyURL.Hostname(), MinVersion: tls.VersionTLS12})
		if err := tlsConn.HandshakeContext(ctx); err != nil {
			connection.Close()
			return nil, errors.New("代理 TLS 连接失败")
		}
		connection = tlsConn
	}
	request := &http.Request{Method: http.MethodConnect, URL: &url.URL{Opaque: address}, Host: address, Header: make(http.Header)}
	if proxyURL.User != nil {
		password, _ := proxyURL.User.Password()
		request.Header.Set("Proxy-Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(proxyURL.User.Username()+":"+password)))
	}
	if err := request.Write(connection); err != nil {
		connection.Close()
		return nil, errors.New("代理 CONNECT 请求失败")
	}
	reader := bufio.NewReader(connection)
	response, err := http.ReadResponse(reader, request)
	if err != nil {
		connection.Close()
		return nil, errors.New("代理 CONNECT 响应失败")
	}
	if response.StatusCode != http.StatusOK {
		connection.Close()
		return nil, fmt.Errorf("代理 CONNECT 返回 HTTP %d", response.StatusCode)
	}
	if reader.Buffered() != 0 {
		connection.Close()
		return nil, errors.New("代理 CONNECT 响应无效")
	}
	_ = connection.SetDeadline(time.Time{})
	return connection, nil
}
