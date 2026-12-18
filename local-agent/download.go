package main

import (
	"context"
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

// Limit each request to 50 MB; larger requests may be rejected by the endpoint.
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

// measureDownload connects directly to the supplied IP, retaining the
// Cloudflare hostname for SNI and HTTP routing. The measurement begins when
// the first response bytes arrive and ends at the time limit. Completed
// responses are followed by another request while the sample is running.
func measureDownload(ctx context.Context, measurement measurementRequest, cfg Config) (result downloadResult, resultErr error) {
	result = downloadResult{IP: measurement.IP, Port: measurement.Port}
	if cfg.Debug {
		startedAt := time.Now()
		defer func() {
			debugf(cfg, "下载测试 ip=%q port=%d requested_ms=%d bytes=%d sampled_ms=%.1f speed_MBps=%.2f ok=%t error=%q elapsed=%s",
				measurement.IP, measurement.Port, measurement.DurationMs, result.Bytes, result.DurationMs, result.DownloadSpeedMBps, result.OK,
				fmt.Sprint(resultErr), time.Since(startedAt).Round(time.Millisecond))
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

	// Each response is bounded; the total is bounded by the sampling duration.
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
