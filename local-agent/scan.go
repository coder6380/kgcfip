package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/netip"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
)

type State struct {
	sync.Mutex
	cond                  *sync.Cond
	Running               bool
	Paused                bool
	TaskID                string
	Stop                  bool
	Results               []Result
	Done, Total           int
	StartedAt, FinishedAt int64
}

func (st *State) ensureCondLocked() *sync.Cond {
	if st.cond == nil {
		st.cond = sync.NewCond(&st.Mutex)
	}
	return st.cond
}

func (st *State) signalLocked() {
	if st.cond != nil {
		st.cond.Broadcast()
	}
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
	st.ensureCondLocked()
	st.TaskID = strconv.FormatInt(time.Now().UnixMilli(), 36) + hex.EncodeToString(b)
	st.Running = true
	st.Paused = false
	st.Stop = false
	st.Results = []Result{}
	st.Done = 0
	st.Total = len(targets)
	st.StartedAt = time.Now().UnixMilli()
	st.FinishedAt = 0
	id := st.TaskID
	go s.run(targets, c)
	return scanResponse{OK: true, Started: true, TaskID: id, Total: len(targets)}, 200
}
func (s *Server) run(targets []Target, c Config) {
	segments := scanSegments(targets)
	startedAt := time.Now()
	var wg sync.WaitGroup
	var next int
	var passed, proxyFailures int
	count := c.Threads
	if count > len(targets) {
		count = len(targets)
	}
	infof("扫描批次开始 | 网段：%s | 目标数：%d | 并发数：%d | 超时：%d毫秒", segments, len(targets), count, c.TimeoutMs)
	for i := 0; i < count; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				s.state.Lock()
				for s.state.Paused && !s.state.Stop && next < len(targets) {
					s.state.ensureCondLocked().Wait()
				}
				if s.state.Stop || next >= len(targets) {
					s.state.Unlock()
					return
				}
				t := targets[next]
				next++
				s.state.Unlock()
				selected, err := c.withProxy(context.Background())
				var r Result
				if err != nil {
					r = Result{IP: t.IP, Host: t.Host, Port: t.Port, Latency: -1, Error: err.Error(), proxyFailure: true}
				} else {
					r = measure(t, selected)
				}
				s.state.Lock()
				s.state.Results = append(s.state.Results, r)
				s.state.Done++
				if r.OK {
					passed++
				}
				if r.proxyFailure {
					proxyFailures++
				}
				s.state.Unlock()
			}
		}()
	}
	wg.Wait()
	s.state.Lock()
	s.state.Running = false
	s.state.Paused = false
	s.state.FinishedAt = time.Now().UnixMilli()
	s.state.signalLocked()
	done, total, stopped := s.state.Done, s.state.Total, s.state.Stop
	s.state.Unlock()
	status := "批次完成"
	if stopped && done < total {
		status = "批次已停止"
	}
	infof("%s | 网段：%s | 已测：%d/%d | 通过：%d | 未通过：%d | 耗时：%.1f秒", status, segments, done, total, passed, done-passed, time.Since(startedAt).Seconds())
	if proxyFailures > 0 {
		warnf("本批次有 %d 个目标因代理不可用或代理检查失败未能完成，请检查代理服务和网络", proxyFailures)
	}
}

// scanSegments 按网段汇总当前批次的地址。网页未传入原始 CIDR，这里展示的是分组前缀。
func scanSegments(targets []Target) string {
	counts := make(map[string]int)
	for _, target := range targets {
		address, err := netip.ParseAddr(strings.Trim(target.IP, "[]"))
		if err != nil {
			counts["其他目标"]++
			continue
		}
		address = address.Unmap()
		bits := 64
		if address.Is4() {
			bits = 24
		}
		prefix := netip.PrefixFrom(address, bits).Masked().String()
		counts[prefix]++
	}
	segments := make([]string, 0, len(counts))
	for segment := range counts {
		segments = append(segments, segment)
	}
	sort.Strings(segments)
	const maxSegments = 8
	var summary []string
	for index, segment := range segments {
		if index == maxSegments {
			summary = append(summary, "等 "+strconv.Itoa(len(segments))+" 个网段")
			break
		}
		summary = append(summary, segment+" ("+strconv.Itoa(counts[segment])+" 个)")
	}
	return strings.Join(summary, ", ")
}
