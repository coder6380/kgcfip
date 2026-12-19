package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// 单次请求限制为 50 MB，避免请求过大被测速接口拒绝。
const maxDownloadBytes int64 = 50_000_000

type measurementRequest struct {
	IP         string `json:"ip"`
	Port       int    `json:"port"`
	DurationMs int    `json:"durationMs"`
}

type downloadResult struct {
	OK                bool    `json:"ok"`
	IP                string  `json:"ip"`
	Port              int     `json:"port"`
	Bytes             int64   `json:"bytes"`
	DurationMs        float64 `json:"durationMs"`
	DownloadSpeedMBps float64 `json:"downloadSpeedMBps"`
}

// measureDownload 连接指定 IP，启用代理池时通过代理连接，并保留 Cloudflare 主机名用于 SNI 和 HTTP 路由。
// 收到首批响应数据后开始计时；单次请求结束后继续请求，直到采样时间结束。
func measureDownload(ctx context.Context, measurement measurementRequest, cfg Config) (downloadResult, error) {
	result, err := measureDownloadOnce(ctx, measurement, cfg)
	if err == nil {
		cfg.markProxyHealthy()
	}
	var recoveryError *proxyRecoveryError
	if err == nil || errors.As(err, &recoveryError) || cfg.proxyPool == nil || cfg.proxy == nil || ctx.Err() != nil {
		return result, err
	}
	replaced, recoveryErr := cfg.recoverProxy(ctx, true)
	if recoveryErr != nil {
		return result, fmt.Errorf("%w; 代理检查或更换失败: %v", err, recoveryErr)
	}
	if replaced {
		result, err = measureDownloadOnce(ctx, measurement, cfg)
		if err == nil {
			cfg.markProxyHealthy()
		}
		return result, err
	}
	return result, err
}

func measureDownloadOnce(ctx context.Context, measurement measurementRequest, cfg Config) (result downloadResult, resultErr error) {
	result = downloadResult{IP: measurement.IP, Port: measurement.Port}
	if cfg.Debug {
		startedAt := time.Now()
		defer func() {
			errorMessage := ""
			if resultErr != nil {
				errorMessage = resultErr.Error()
			}
			debugf(cfg, "下载测试 | IP：%s | 端口：%d | 设定时长：%d毫秒 | 字节数：%d | 实际时长：%.1f毫秒 | 速度：%.2f MB/s | 通过：%s | 错误：%s | 总耗时：%s",
				measurement.IP, measurement.Port, measurement.DurationMs, result.Bytes, result.DurationMs, result.DownloadSpeedMBps, yesNo(result.OK),
				logErrorText(errorMessage), time.Since(startedAt).Round(time.Millisecond))
		}()
	}
	address := net.JoinHostPort(strings.Trim(measurement.IP, "[]"), strconv.Itoa(measurement.Port))
	transport := &http.Transport{
		DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return cfg.dial(ctx, address, 10*time.Second)
		},
		TLSClientConfig:       tlsConfig(cfg),
		TLSHandshakeTimeout:   10 * time.Second,
		ResponseHeaderTimeout: 15 * time.Second,
		DisableCompression:    true,
	}
	defer transport.CloseIdleConnections()
	client := &http.Client{Transport: transport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	requestCtx, cancel := context.WithCancel(ctx)
	defer cancel()
	buffer := make([]byte, 32*1024)
	var start time.Time
	var timer *time.Timer
	var sampleExpired atomic.Bool
	firstByteTimer := time.AfterFunc(15*time.Second, cancel)
	defer firstByteTimer.Stop()
	defer func() {
		if timer != nil {
			timer.Stop()
		}
	}()
	url := "https://" + cfg.HTTPHost + "/__down?bytes=" + strconv.FormatInt(maxDownloadBytes, 10)

	// 单次响应受大小限制，总下载量由采样时长限制。
	for {
		if ctx.Err() != nil {
			return result, ctx.Err()
		}
		if sampleExpired.Load() {
			break
		}
		request, err := http.NewRequestWithContext(requestCtx, http.MethodGet, url, nil)
		if err != nil {
			return result, err
		}
		request.Host = cfg.HTTPHost
		request.Header.Set("Cache-Control", "no-cache")
		response, err := client.Do(request)
		if err != nil {
			if ctx.Err() != nil {
				return result, ctx.Err()
			}
			if sampleExpired.Load() {
				break
			}
			return result, err
		}
		if response.StatusCode != http.StatusOK {
			response.Body.Close()
			return result, fmt.Errorf("HTTP %d", response.StatusCode)
		}
		mediaType, _, err := mime.ParseMediaType(response.Header.Get("Content-Type"))
		if err != nil || mediaType != "application/octet-stream" {
			response.Body.Close()
			return result, fmt.Errorf("无效的下载响应类型: %q", response.Header.Get("Content-Type"))
		}
		limited := io.LimitReader(response.Body, maxDownloadBytes)
		var responseBytes int64
		for {
			bytesRead, readErr := limited.Read(buffer)
			if bytesRead > 0 {
				if start.IsZero() {
					start = time.Now()
					firstByteTimer.Stop()
					timer = time.AfterFunc(time.Duration(measurement.DurationMs)*time.Millisecond, func() {
						sampleExpired.Store(true)
						cancel()
					})
				}
				responseBytes += int64(bytesRead)
				result.Bytes += int64(bytesRead)
			}
			if readErr != nil {
				response.Body.Close()
				if ctx.Err() != nil {
					return result, ctx.Err()
				}
				if sampleExpired.Load() {
					break
				}
				if readErr != io.EOF {
					return result, readErr
				}
				if responseBytes == 0 {
					return result, fmt.Errorf("empty download")
				}
				break
			}
		}
	}
	if result.Bytes == 0 {
		return result, fmt.Errorf("empty download")
	}
	duration := time.Since(start).Seconds()
	if duration <= 0 {
		return result, fmt.Errorf("download duration too short")
	}
	result.DurationMs = duration * 1000
	result.DownloadSpeedMBps = float64(result.Bytes) / duration / 1_000_000
	result.OK = true
	return result, nil
}
