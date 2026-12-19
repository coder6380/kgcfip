package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"
)

const (
	maxScanBodyBytes    = 32 << 20
	maxSingleBodyBytes  = 64 << 10
	maxRetestLatencyMs  = 1_000_000_000
	defaultDownloadTime = 3000
	minDownloadTime     = 100
	maxDownloadTime     = 15000
)

type errorResponse struct {
	OK    bool   `json:"ok"`
	Error string `json:"error"`
}

type taskSummary struct {
	TaskID    string `json:"taskId"`
	Done      int    `json:"done"`
	Total     int    `json:"total"`
	StartedAt int64  `json:"startedAt"`
}

type statusResponse struct {
	OK               bool         `json:"ok"`
	Service          string       `json:"service"`
	Version          string       `json:"version"`
	AgentID          string       `json:"agentId"`
	ProxyPoolEnabled bool         `json:"proxyPoolEnabled"`
	Running          bool         `json:"running"`
	Paused           bool         `json:"paused"`
	Task             *taskSummary `json:"task"`
}

type progressResponse struct {
	OK         bool     `json:"ok"`
	TaskID     *string  `json:"taskId"`
	Running    bool     `json:"running"`
	Paused     bool     `json:"paused"`
	Done       int      `json:"done"`
	Total      int      `json:"total"`
	Since      int      `json:"since"`
	Count      int      `json:"count"`
	Results    []Result `json:"results"`
	StartedAt  int64    `json:"startedAt"`
	FinishedAt int64    `json:"finishedAt"`
}

type stopResponse struct {
	OK      bool   `json:"ok"`
	Stopped bool   `json:"stopped"`
	Message string `json:"message,omitempty"`
}

type pauseResponse struct {
	OK      bool   `json:"ok"`
	Paused  bool   `json:"paused"`
	Message string `json:"message,omitempty"`
}

type resumeResponse struct {
	OK      bool   `json:"ok"`
	Resumed bool   `json:"resumed"`
	Message string `json:"message,omitempty"`
}

// decodeJSON 限制请求体大小，并确保其中只有一个 JSON 值。
// 允许空扫描请求体，以兼容原有接口。
func decodeJSON(w http.ResponseWriter, r *http.Request, limit int64, dst any, allowEmpty bool) error {
	decoder := json.NewDecoder(http.MaxBytesReader(w, r.Body, limit))
	if err := decoder.Decode(dst); err != nil {
		if allowEmpty && errors.Is(err, io.EOF) {
			return nil
		}
		return err
	}
	var extra any
	if err := decoder.Decode(&extra); !errors.Is(err, io.EOF) {
		if err != nil {
			return err
		}
		return errors.New("请求体必须是单个 JSON 值")
	}
	return nil
}

func writeJSON(w http.ResponseWriter, status int, value any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(value)
}

func writeError(w http.ResponseWriter, status int, err error) {
	writeJSON(w, status, errorResponse{Error: err.Error()})
}

func setCORS(w http.ResponseWriter, r *http.Request) {
	origin := r.Header.Get("Origin")
	if origin == "" {
		origin = "*"
	}
	w.Header().Set("Access-Control-Allow-Origin", origin)
	w.Header().Set("Vary", "Origin")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Access-Control-Request-Private-Network")
	w.Header().Set("Access-Control-Allow-Private-Network", "true")
	w.Header().Set("Access-Control-Max-Age", "86400")
}

type debugResponseWriter struct {
	http.ResponseWriter
	status int
}

func (w *debugResponseWriter) WriteHeader(status int) {
	if w.status == 0 {
		w.status = status
	}
	w.ResponseWriter.WriteHeader(status)
}

func (w *debugResponseWriter) Write(data []byte) (int, error) {
	if w.status == 0 {
		w.status = http.StatusOK
	}
	return w.ResponseWriter.Write(data)
}

// Unwrap 让 HTTP 响应控制器能够访问底层响应写入器。
func (w *debugResponseWriter) Unwrap() http.ResponseWriter { return w.ResponseWriter }

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.cfg.Debug {
		startedAt := time.Now()
		recorder := &debugResponseWriter{ResponseWriter: w}
		w = recorder
		defer func() {
			status := recorder.status
			if status == 0 && r.Context().Err() == nil {
				status = http.StatusOK
			}
			debugf(s.cfg, "接口请求 | 方法：%s | 路径：%s | 状态码：%d | 耗时：%s | 已取消：%s",
				r.Method, r.URL.Path, status, time.Since(startedAt).Round(time.Millisecond), yesNo(r.Context().Err() != nil))
		}()
	}
	setCORS(w, r)
	if r.Method == http.MethodOptions {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	switch {
	case r.Method == http.MethodGet && r.URL.Path == "/status":
		s.handleStatus(w)
	case r.Method == http.MethodPost && r.URL.Path == "/scan":
		s.handleScan(w, r)
	case r.Method == http.MethodGet && r.URL.Path == "/progress":
		s.handleProgress(w, r)
	case r.Method == http.MethodPost && r.URL.Path == "/pause":
		s.handlePause(w)
	case r.Method == http.MethodPost && r.URL.Path == "/resume":
		s.handleResume(w)
	case r.Method == http.MethodPost && r.URL.Path == "/stop":
		s.handleStop(w)
	case r.Method == http.MethodPost && r.URL.Path == "/latency":
		s.handleLatency(w, r)
	case r.Method == http.MethodPost && r.URL.Path == "/download":
		s.handleDownload(w, r)
	default:
		writeError(w, http.StatusNotFound, fmt.Errorf("未知接口 %s", r.URL.Path))
	}
}

func (s *Server) handleStatus(w http.ResponseWriter) {
	hostname, _ := os.Hostname()
	s.state.Lock()
	response := statusResponse{OK: true, Service: "kgcfip-agent", Version: version, AgentID: hostname, Running: s.state.Running, Paused: s.state.Running && s.state.Paused, ProxyPoolEnabled: s.cfg.proxyPool != nil}
	if s.state.Running {
		response.Task = &taskSummary{TaskID: s.state.TaskID, Done: s.state.Done, Total: s.state.Total, StartedAt: s.state.StartedAt}
	}
	s.state.Unlock()
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleScan(w http.ResponseWriter, r *http.Request) {
	var payload Payload
	if err := decodeJSON(w, r, maxScanBodyBytes, &payload, true); err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	response, code := s.start(payload)
	writeJSON(w, code, response)
}

func (s *Server) handleProgress(w http.ResponseWriter, r *http.Request) {
	since, _ := strconv.Atoi(r.URL.Query().Get("since"))
	if since < 0 {
		since = 0
	}
	s.state.Lock()
	st := &s.state
	index := since
	if index > len(st.Results) {
		index = len(st.Results)
	}
	results := append([]Result{}, st.Results[index:]...)
	response := progressResponse{OK: true, Running: st.Running, Paused: st.Running && st.Paused, Done: st.Done, Total: st.Total,
		Since: since, Count: len(results), Results: results, StartedAt: st.StartedAt, FinishedAt: st.FinishedAt}
	if st.TaskID != "" {
		id := st.TaskID
		response.TaskID = &id
	}
	s.state.Unlock()
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handlePause(w http.ResponseWriter) {
	s.state.Lock()
	running := s.state.Running && !s.state.Stop
	changed := false
	taskID := s.state.TaskID
	if running && !s.state.Paused {
		s.state.Paused = true
		changed = true
	}
	paused := running && s.state.Paused
	s.state.Unlock()
	debugf(s.cfg, "暂停扫描 | 任务编号：%s | 状态变更：%s", taskID, yesNo(changed))
	if changed {
		infof("已收到暂停扫描请求，等待当前目标结束后暂停")
	}
	response := pauseResponse{OK: true, Paused: paused}
	if !running {
		response.Message = "当前没有运行中的任务"
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleResume(w http.ResponseWriter) {
	s.state.Lock()
	running := s.state.Running && !s.state.Stop
	resumed := false
	taskID := s.state.TaskID
	if running && s.state.Paused {
		s.state.Paused = false
		s.state.signalLocked()
		resumed = true
	}
	s.state.Unlock()
	debugf(s.cfg, "继续扫描 | 任务编号：%s | 状态变更：%s", taskID, yesNo(resumed))
	if resumed {
		infof("已继续扫描任务")
	}
	response := resumeResponse{OK: true, Resumed: resumed}
	if !running {
		response.Message = "当前没有运行中的任务"
	}
	writeJSON(w, http.StatusOK, response)
}

func (s *Server) handleStop(w http.ResponseWriter) {
	s.state.Lock()
	running := s.state.Running
	taskID := s.state.TaskID
	if running {
		s.state.Stop = true
		s.state.Paused = false
		s.state.signalLocked()
	}
	s.state.Unlock()
	debugf(s.cfg, "停止扫描 | 任务编号：%s | 任务运行中：%s", taskID, yesNo(running))
	if running {
		infof("已收到停止扫描请求，等待当前目标结束")
	}
	response := stopResponse{OK: true, Stopped: running}
	if !running {
		response.Message = "当前没有运行中的任务"
	}
	writeJSON(w, http.StatusOK, response)
}

func decodeTarget(w http.ResponseWriter, r *http.Request) (measurementRequest, error) {
	var payload measurementRequest
	if err := decodeJSON(w, r, maxSingleBodyBytes, &payload, false); err != nil {
		return payload, err
	}
	if net.ParseIP(payload.IP) == nil || payload.Port < 1 || payload.Port > 65535 {
		return payload, errors.New("invalid IP or port")
	}
	return payload, nil
}

func (s *Server) handleLatency(w http.ResponseWriter, r *http.Request) {
	payload, err := decodeTarget(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	cfg, err := s.cfg.withProxy(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	// 手动复测返回测量结果，不套用扫描时的延迟筛选条件。
	cfg.LatencyLimit = maxRetestLatencyMs
	result := measureContext(r.Context(), Target{IP: payload.IP, Host: payload.IP, Port: payload.Port}, cfg)
	if r.Context().Err() == nil {
		writeJSON(w, http.StatusOK, result)
	}
}

func (s *Server) handleDownload(w http.ResponseWriter, r *http.Request) {
	payload, err := decodeTarget(w, r)
	if err != nil {
		writeError(w, http.StatusBadRequest, err)
		return
	}
	if payload.DurationMs == 0 {
		payload.DurationMs = defaultDownloadTime
	}
	if payload.DurationMs < minDownloadTime || payload.DurationMs > maxDownloadTime {
		writeError(w, http.StatusBadRequest, errors.New("durationMs must be between 100 and 15000"))
		return
	}
	cfg, err := s.cfg.withProxy(r.Context())
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	result, err := measureDownload(r.Context(), payload, cfg)
	if r.Context().Err() != nil {
		return
	}
	if err != nil {
		writeError(w, http.StatusBadGateway, err)
		return
	}
	writeJSON(w, http.StatusOK, result)
}
