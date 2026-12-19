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
	"syscall"
	"time"

	"golang.org/x/net/proxy"
)

type proxyEndpoint struct {
	url        *url.URL
	generation uint64
}
type proxyBackoffEntry struct {
	until      time.Time
	err        error
	authBypass bool
}

type proxyRecoveryFlight struct {
	done        chan struct{}
	cancel      context.CancelFunc
	waiters     int
	replaced    bool
	replacement proxyEndpoint
	err         error
}

type proxyPool struct {
	mu            sync.Mutex
	healthMu      sync.Mutex
	address, api  string
	entries       []proxyEndpoint
	generation    uint64
	unverified    uint64
	next          int
	nextRefresh   time.Time
	healthy       map[string]time.Time
	healthBackoff map[string]proxyBackoffEntry
	inflight      map[string]*proxyRecoveryFlight
	apiCalls      int
	notices       logLimiter
}

const (
	proxyRefreshCooldown  = 30 * time.Second
	proxyHealthCacheTTL   = 5 * time.Second
	proxyHealthBackoffTTL = 5 * time.Second
)

// 该代理服务商使用 435 和 436 表示代理认证失败；407 为标准代理认证错误。
const (
	providerProxyAuthFailed435 = 435
	providerProxyAuthFailed436 = 436
)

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
		pool.apiCalls++
		startedAt := time.Now()
		infof("正在请求代理 API | 本次运行第 %d 次", pool.apiCalls)
		request, _ := http.NewRequestWithContext(ctx, http.MethodGet, pool.api, nil)
		client := &http.Client{Transport: &http.Transport{Proxy: nil}, Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
		response, err := client.Do(request)
		if err != nil {
			errorf("代理 API 请求失败 | 无法连接或请求超时")
			return errors.New("获取代理池 API 失败")
		}
		defer response.Body.Close()
		if response.StatusCode != 200 {
			errorf("代理 API 请求失败 | HTTP %d", response.StatusCode)
			return fmt.Errorf("代理池 API 返回 HTTP %d", response.StatusCode)
		}
		data, err := io.ReadAll(io.LimitReader(response.Body, 1024*1024+1))
		if err != nil || len(data) > 1024*1024 {
			errorf("代理 API 请求失败 | 响应读取失败或数据过大")
			return errors.New("读取代理池 API 失败或数据过大")
		}
		before := len(entries)
		if err := add(data); err != nil {
			errorf("代理 API 请求失败 | 返回的代理列表格式无效")
			return err
		}
		infof("代理 API 请求成功 | 本次返回 %d 个地址 | 耗时 %s", len(entries)-before, time.Since(startedAt).Round(time.Millisecond))
	}
	if len(entries) == 0 {
		pool.notices.warn("empty", "代理池没有可用地址")
		return errors.New("代理池为空")
	}
	pool.generation++
	for index := range entries {
		entries[index].generation = pool.generation
	}
	pool.entries = entries
	pool.next = 0
	return nil
}

func (config Config) withProxy(ctx context.Context) (Config, error) {
	if config.proxyPool == nil {
		return config, nil
	}
	pool := config.proxyPool
	pool.mu.Lock()
	defer pool.mu.Unlock()
	if len(pool.entries) == 0 && pool.api != "" {
		if err := pool.refreshAfterFailure(ctx); err != nil {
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

// refreshAfterFailure 限制故障期间的代理提取频率，避免耗尽额度。
// 调用方必须持有 pool.mu。
func (pool *proxyPool) refreshAfterFailure(ctx context.Context) error {
	if time.Now().Before(pool.nextRefresh) {
		pool.notices.warn("cooldown", "代理更换过于频繁，暂缓提取；请检查代理服务和网络")
		return errors.New("代理更换过于频繁，暂缓获取新代理")
	}
	pool.nextRefresh = time.Now().Add(proxyRefreshCooldown)
	if err := pool.refresh(ctx); err != nil {
		return err
	}
	pool.unverified = pool.generation
	return nil
}

// replaceFailed 移除不可用代理；多个扫描同时使用同一代理时只处理一次。
func (pool *proxyPool) replaceFailed(ctx context.Context, failed proxyEndpoint) (proxyEndpoint, error) {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	if pool.unverified == failed.generation {
		hasAlternative := false
		for _, entry := range pool.entries {
			if entry.generation != failed.generation || entry.url.String() != failed.url.String() {
				hasAlternative = true
				break
			}
		}
		if !hasAlternative {
			pool.notices.warn("unverified", "新代理验证失败，已暂停继续提取；将继续检查当前代理")
			return proxyEndpoint{}, errors.New("新获取的代理尚未验证成功，暂停继续提取，请检查代理服务和网络")
		}
	}
	remaining := pool.entries[:0]
	removed := false
	for _, entry := range pool.entries {
		if entry.generation != failed.generation || entry.url.String() != failed.url.String() {
			remaining = append(remaining, entry)
		} else {
			removed = true
		}
	}
	pool.entries = remaining
	if len(pool.entries) == 0 {
		if pool.api == "" {
			return proxyEndpoint{}, errors.New("代理不可用")
		}
		if err := pool.refreshAfterFailure(ctx); err != nil {
			return proxyEndpoint{}, err
		}
	}
	entry := pool.entries[pool.next%len(pool.entries)]
	pool.next = (pool.next + 1) % len(pool.entries)
	if removed {
		infof("已切换代理 | 当前 %s", entry.url.Host)
	}
	return entry, nil
}

type proxyUnavailableError struct {
	message string
	cause   error
}

func (err *proxyUnavailableError) Error() string { return err.message }
func (err *proxyUnavailableError) Unwrap() error { return err.cause }

type proxyTunnelError struct {
	message string
	status  int
}

func (err *proxyTunnelError) Error() string { return err.message }

type proxyRecoveryError struct{ cause error }

func (err *proxyRecoveryError) Error() string {
	return "代理检查或更换失败: " + err.cause.Error()
}
func (err *proxyRecoveryError) Unwrap() error { return err.cause }

type proxyForwardDialer struct {
	dialer net.Dialer
	failed bool
}

func (dialer *proxyForwardDialer) Dial(network, address string) (net.Conn, error) {
	connection, err := dialer.dialer.Dial(network, address)
	dialer.failed = err != nil
	return connection, err
}

func (dialer *proxyForwardDialer) DialContext(ctx context.Context, network, address string) (net.Conn, error) {
	connection, err := dialer.dialer.DialContext(ctx, network, address)
	dialer.failed = err != nil
	return connection, err
}

func (config Config) dial(parent context.Context, address string, timeout time.Duration) (net.Conn, error) {
	connection, err := config.dialOnce(parent, address, timeout)
	var unavailable *proxyUnavailableError
	var tunnelError *proxyTunnelError
	if err == nil || config.proxyPool == nil || config.proxy == nil || parent.Err() != nil {
		return connection, err
	}
	if !errors.As(err, &unavailable) && !errors.As(err, &tunnelError) {
		return connection, err
	}
	explicitAuthFailure := errors.As(err, &tunnelError) && proxyAuthenticationFailed(tunnelError.status)
	useHealthyCache := errors.As(err, &tunnelError) && !explicitAuthFailure
	replaced, recoveryErr := config.recoverProxyForFailure(parent, useHealthyCache, explicitAuthFailure)
	if recoveryErr != nil {
		return nil, &proxyRecoveryError{cause: recoveryErr}
	}
	if !replaced {
		return nil, err
	}
	return config.dialOnce(parent, address, timeout)
}

func proxyEndpointKey(endpoint proxyEndpoint) string {
	return fmt.Sprintf("%d:%s", endpoint.generation, endpoint.url.String())
}

// recoverProxy 在更换代理之前复查原因不明的连接失败。
func (config Config) recoverProxy(parent context.Context, useHealthyCache bool) (bool, error) {
	return config.recoverProxyForFailure(parent, useHealthyCache, false)
}

// recoverProxyForFailure 合并同一代理的并发复查并缓存失败退避结果，避免多个协程串行排队卡住。
func (config Config) recoverProxyForFailure(parent context.Context, useHealthyCache, explicitAuthFailure bool) (bool, error) {
	if config.proxyPool == nil || config.proxy == nil || parent.Err() != nil {
		return false, parent.Err()
	}
	pool := config.proxyPool
	endpoint := *config.proxy
	if !pool.proxyIsCurrent(endpoint) {
		return config.replaceEndpoint(parent, endpoint)
	}
	key := proxyEndpointKey(endpoint)
	pool.healthMu.Lock()
	if flight := pool.inflight[key]; flight != nil {
		flight.waiters++
		pool.healthMu.Unlock()
		return config.waitRecoveryFlight(parent, pool, key, flight)
	}
	now := time.Now()
	if useHealthyCache && now.Before(pool.healthy[key]) {
		pool.healthMu.Unlock()
		return false, nil
	}
	if backoff, ok := pool.healthBackoff[key]; ok && now.Before(backoff.until) {
		if !explicitAuthFailure || !backoff.authBypass {
			pool.healthMu.Unlock()
			return false, backoff.err
		}
	}
	flight := pool.startRecoveryFlight(config, endpoint, key)
	pool.healthMu.Unlock()
	return config.waitRecoveryFlight(parent, pool, key, flight)
}

// startRecoveryFlight 为指定代理启动单个复查任务，调用方必须持有 pool.healthMu。
func (pool *proxyPool) startRecoveryFlight(config Config, endpoint proxyEndpoint, key string) *proxyRecoveryFlight {
	flightCtx, cancel := context.WithCancel(context.Background())
	flight := &proxyRecoveryFlight{
		done:    make(chan struct{}),
		cancel:  cancel,
		waiters: 1,
	}
	if pool.inflight == nil {
		pool.inflight = make(map[string]*proxyRecoveryFlight)
	}
	pool.inflight[key] = flight
	checkConfig := config
	endpointCopy := endpoint
	checkConfig.proxy = &endpointCopy
	go func() {
		defer cancel()
		replaced, replacement, err := pool.runRecoveryCheck(flightCtx, checkConfig, endpointCopy, key)
		flight.replaced = replaced
		flight.replacement = replacement
		flight.err = err
		pool.healthMu.Lock()
		if pool.inflight[key] == flight {
			delete(pool.inflight, key)
		}
		if replaced {
			delete(pool.healthy, key)
			delete(pool.healthBackoff, key)
		}
		close(flight.done)
		pool.healthMu.Unlock()
	}()
	return flight
}

// waitRecoveryFlight 等待共享的复查结果；最后一个等待者取消时会中止底层复查。
func (config Config) waitRecoveryFlight(parent context.Context, pool *proxyPool, key string, flight *proxyRecoveryFlight) (bool, error) {
	select {
	case <-flight.done:
		if flight.replaced {
			*config.proxy = flight.replacement
			return true, nil
		}
		return false, flight.err
	case <-parent.Done():
		pool.healthMu.Lock()
		flight.waiters--
		if flight.waiters == 0 && pool.inflight[key] == flight {
			delete(pool.inflight, key)
			flight.cancel()
		}
		pool.healthMu.Unlock()
		return false, parent.Err()
	}
}

func (config Config) replaceEndpoint(parent context.Context, endpoint proxyEndpoint) (bool, error) {
	replacement, refreshErr := config.proxyPool.replaceFailed(parent, endpoint)
	if refreshErr != nil {
		return false, refreshErr
	}
	*config.proxy = replacement
	return true, nil
}

func (pool *proxyPool) setHealthy(key string, until time.Time) {
	pool.healthMu.Lock()
	defer pool.healthMu.Unlock()
	if pool.healthy == nil {
		pool.healthy = make(map[string]time.Time)
	}
	pool.healthy[key] = until
	delete(pool.healthBackoff, key)
}

func (pool *proxyPool) setHealthBackoff(key string, err error, authBypass bool) {
	pool.healthMu.Lock()
	defer pool.healthMu.Unlock()
	if pool.healthBackoff == nil {
		pool.healthBackoff = make(map[string]proxyBackoffEntry)
	}
	pool.healthBackoff[key] = proxyBackoffEntry{
		until:      time.Now().Add(proxyHealthBackoffTTL),
		err:        err,
		authBypass: authBypass,
	}
}

// runRecoveryCheck 执行两次代理复查，并在确认失效后调用 replaceFailed。
// 调用期间不得持有 pool.healthMu，避免阻塞其他代理和缓存读取。
func (pool *proxyPool) runRecoveryCheck(ctx context.Context, config Config, endpoint proxyEndpoint, key string) (bool, proxyEndpoint, error) {
	if pool.proxyIsCurrent(endpoint) {
		confirmedFailures := 0
		failureReason := ""
		for attempt := 0; attempt < 2; attempt++ {
			if attempt > 0 {
				timer := time.NewTimer(500 * time.Millisecond)
				select {
				case <-timer.C:
				case <-ctx.Done():
					timer.Stop()
					return false, proxyEndpoint{}, ctx.Err()
				}
			}
			if healthErr := config.proxyHealthCheck(ctx, 8*time.Second); healthErr == nil {
				debugf(config, "代理复查成功 | 代理 %s | 尝试 %d", endpoint.url.Host, attempt+1)
				pool.setHealthy(key, time.Now().Add(proxyHealthCacheTTL))
				config.markProxyHealthy()
				return false, proxyEndpoint{}, nil
			} else {
				debugf(config, "代理复查失败 | 代理 %s | 尝试 %d | 错误 %v", endpoint.url.Host, attempt+1, healthErr)
				var responseErr *proxyTunnelError
				var connectionErr *proxyUnavailableError
				// Windows 使用 10061 表示连接被拒绝。
				if errors.As(healthErr, &responseErr) && proxyAuthenticationFailed(responseErr.status) ||
					errors.As(healthErr, &connectionErr) && (errors.Is(connectionErr, syscall.ECONNREFUSED) || errors.Is(connectionErr, syscall.Errno(10061))) {
					confirmedFailures++
					if responseErr != nil && proxyAuthenticationFailed(responseErr.status) {
						failureReason = fmt.Sprintf("认证失败 HTTP %d", responseErr.status)
					} else {
						failureReason = "连接被拒绝"
					}
				}
			}
			if ctx.Err() != nil {
				return false, proxyEndpoint{}, ctx.Err()
			}
		}
		if confirmedFailures != 2 {
			err := errors.New("代理状态无法确认，未提取新代理")
			pool.setHealthBackoff(key, err, true)
			pool.notices.warn("health-uncertain", "代理复查超时或返回不明错误，暂不提取新代理，请检查代理服务和网络")
			return false, proxyEndpoint{}, err
		}
		pool.notices.warn("health-failure", fmt.Sprintf("代理连续两次复查失败，准备更换 | 代理 %s | 原因：%s", endpoint.url.Host, failureReason))
	}
	if ctx.Err() != nil {
		return false, proxyEndpoint{}, ctx.Err()
	}
	replacement, refreshErr := pool.replaceFailed(ctx, endpoint)
	if refreshErr != nil {
		if ctx.Err() == nil {
			pool.setHealthBackoff(key, refreshErr, false)
		}
		return false, proxyEndpoint{}, refreshErr
	}
	return true, replacement, nil
}

func proxyAuthenticationFailed(status int) bool {
	return status == http.StatusProxyAuthRequired || status == providerProxyAuthFailed435 || status == providerProxyAuthFailed436
}

func (config Config) markProxyHealthy() {
	if config.proxyPool == nil || config.proxy == nil {
		return
	}
	pool := config.proxyPool
	endpoint := *config.proxy
	pool.mu.Lock()
	if pool.unverified == endpoint.generation {
		pool.unverified = 0
	}
	pool.mu.Unlock()
	pool.healthMu.Lock()
	delete(pool.healthBackoff, proxyEndpointKey(endpoint))
	pool.healthMu.Unlock()
}

func (pool *proxyPool) proxyIsCurrent(endpoint proxyEndpoint) bool {
	pool.mu.Lock()
	defer pool.mu.Unlock()
	for _, current := range pool.entries {
		if current.generation == endpoint.generation && current.url.String() == endpoint.url.String() {
			return true
		}
	}
	return false
}

// proxyHealthCheck 通过已知服务复查代理，避免单个目标失败时误提取新代理。
func (config Config) proxyHealthCheck(parent context.Context, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(parent, timeout)
	defer cancel()
	address := net.JoinHostPort(config.HTTPHost, "443")
	connection, err := config.dialOnce(ctx, address, timeout)
	if err != nil {
		return err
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
	tlsSettings.ServerName = config.HTTPHost
	tlsConnection := tls.Client(connection, tlsSettings)
	if err := tlsConnection.HandshakeContext(ctx); err != nil {
		return err
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+config.HTTPHost+config.TracePath, nil)
	if err != nil {
		return err
	}
	request.Close = true
	if err := request.Write(tlsConnection); err != nil {
		return err
	}
	response, err := http.ReadResponse(bufio.NewReader(tlsConnection), request)
	if err != nil {
		return err
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return fmt.Errorf("代理检查返回 HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, 64*1024))
	if err != nil {
		return err
	}
	fields := make(map[string]string)
	for _, line := range strings.Split(string(body), "\n") {
		key, value, found := strings.Cut(line, "=")
		if found {
			fields[strings.TrimSpace(key)] = strings.TrimSpace(value)
		}
	}
	if !strings.EqualFold(fields["h"], config.HTTPHost) || net.ParseIP(fields["ip"]) == nil || len(fields["colo"]) != 3 {
		return errors.New("代理检查返回无效的 trace 响应")
	}
	return nil
}

func (config Config) dialOnce(parent context.Context, address string, timeout time.Duration) (net.Conn, error) {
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
		forward := &proxyForwardDialer{}
		dialer, err := proxy.SOCKS5("tcp", proxyURL.Host, auth, forward)
		if err != nil {
			return nil, errors.New("SOCKS5 代理初始化失败")
		}
		contextDialer, ok := dialer.(proxy.ContextDialer)
		if !ok {
			return nil, errors.New("SOCKS5 代理不支持取消")
		}
		connection, err := contextDialer.DialContext(ctx, "tcp", address)
		if err != nil {
			if forward.failed && parent.Err() == nil {
				return nil, &proxyUnavailableError{message: "SOCKS5 代理连接失败", cause: err}
			}
			return nil, &proxyTunnelError{message: "SOCKS5 代理连接失败"}
		}
		return connection, nil
	}
	connection, err := (&net.Dialer{}).DialContext(ctx, "tcp", proxyURL.Host)
	if err != nil {
		return nil, &proxyUnavailableError{message: "代理连接失败", cause: err}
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
			return nil, &proxyUnavailableError{message: "代理 TLS 连接失败", cause: err}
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
		return nil, &proxyTunnelError{message: "代理 CONNECT 请求失败"}
	}
	reader := bufio.NewReader(connection)
	response, err := http.ReadResponse(reader, request)
	if err != nil {
		connection.Close()
		return nil, &proxyTunnelError{message: "代理 CONNECT 响应失败"}
	}
	if response.StatusCode != http.StatusOK {
		connection.Close()
		return nil, &proxyTunnelError{message: fmt.Sprintf("代理 CONNECT 返回 HTTP %d", response.StatusCode), status: response.StatusCode}
	}
	if reader.Buffered() != 0 {
		connection.Close()
		return nil, &proxyTunnelError{message: "代理 CONNECT 响应无效"}
	}
	_ = connection.SetDeadline(time.Time{})
	return connection, nil
}
