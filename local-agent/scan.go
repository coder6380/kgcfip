package main

import (
	"crypto/rand"
	"encoding/hex"
	"log"
	"strconv"
	"sync"
	"time"
)

type State struct {
	sync.Mutex
	Running               bool
	TaskID                string
	Stop                  bool
	Results               []Result
	Done, Total           int
	StartedAt, FinishedAt int64
}
type Server struct {
	cfg   Config
	state State
}

type scanResponse struct {
	OK      bool   `json:"ok"`
	Started bool   `json:"started,omitempty"`
	TaskID  string `json:"taskId,omitempty"`
	Total   int    `json:"total,omitempty"`
	Error   string `json:"error,omitempty"`
}

func (s *Server) start(p Payload) (scanResponse, int) {
	targets := normalize(p, s.cfg.Port)
	s.state.Lock()
	defer s.state.Unlock()
	st := &s.state
	if st.Running {
		return scanResponse{Error: "已有任务正在运行，请先停止或等待完成"}, 409
	}
	if len(targets) == 0 {
		return scanResponse{Error: "没有可测速的目标"}, 400
	}
	c := s.cfg
	c.Threads = choose(p.Threads, c.Threads)
	c.TimeoutMs = choose(p.TimeoutMs, c.TimeoutMs)
	c.LatencyLimit = choose(p.LatencyLimit, c.LatencyLimit)
	if p.SNI != "" {
		c.SNI = p.SNI
	}
	if p.HTTPHost != "" {
		c.HTTPHost = p.HTTPHost
	}
	if c.Threads < 1 {
		c.Threads = 1
	}
	if c.Threads > 512 {
		c.Threads = 512
	}
	if c.TimeoutMs <= 0 {
		return scanResponse{Error: "超时必须大于 0"}, 400
	}
	for _, t := range targets {
		if t.Port < 1 || t.Port > 65535 {
			return scanResponse{Error: "目标端口无效"}, 400
		}
	}
	b := make([]byte, 3)
	if _, err := rand.Read(b); err != nil {
		return scanResponse{Error: "无法生成任务 ID"}, 500
	}
	st.TaskID = strconv.FormatInt(time.Now().UnixMilli(), 36) + hex.EncodeToString(b)
	st.Running = true
	st.Stop = false
	st.Results = []Result{}
	st.Done = 0
	st.Total = len(targets)
	st.StartedAt = time.Now().UnixMilli()
	st.FinishedAt = 0
	id := st.TaskID
	go s.run(targets, c, id)
	return scanResponse{OK: true, Started: true, TaskID: id, Total: len(targets)}, 200
}
func (s *Server) run(targets []Target, c Config, taskID string) {
	debugf(c, "开始扫描 task=%s 目标数=%d 并发=%d 超时=%dms 延迟上限=%dms", taskID, len(targets), c.Threads, c.TimeoutMs, c.LatencyLimit)
	var wg sync.WaitGroup
	var next int
	count := c.Threads
	if count > len(targets) {
		count = len(targets)
	}
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				s.state.Lock()
				if s.state.Stop || next >= len(targets) {
					s.state.Unlock()
					return
				}
				t := targets[next]
				next++
				s.state.Unlock()
				r := measure(t, c)
				s.state.Lock()
				s.state.Results = append(s.state.Results, r)
				s.state.Done++
				s.state.Unlock()
			}
		}()
	}
	wg.Wait()
	s.state.Lock()
	s.state.Running = false
	s.state.FinishedAt = time.Now().UnixMilli()
	log.Printf("任务 %s 完成：%d/%d", s.state.TaskID, s.state.Done, s.state.Total)
	s.state.Unlock()
}
