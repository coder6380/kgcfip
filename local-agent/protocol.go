package main

import (
	"encoding/json"
	"fmt"
	"math"
	"strconv"
	"strings"
)

type Target struct {
	Host string `json:"host"`
	IP   string `json:"ip"`
	Port int    `json:"port"`
}
type Payload struct {
	Targets      []json.RawMessage `json:"targets"`
	IPs          []string          `json:"ips"`
	Port         int               `json:"port"`
	Threads      int               `json:"threads"`
	TimeoutMs    int               `json:"timeoutMs"`
	LatencyLimit int               `json:"latencyLimit"`
	SNI          string            `json:"sni"`
	HTTPHost     string            `json:"httpHost"`
	Source       string            `json:"source"`
}

// Numeric fields from the existing web client may be JSON strings.
func normalizeNumbers(data []byte, keys ...string) ([]byte, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return nil, err
	}
	for _, key := range keys {
		raw, ok := fields[key]
		if !ok || len(raw) == 0 || raw[0] != '"' {
			continue
		}
		var str string
		if err := json.Unmarshal(raw, &str); err != nil {
			return nil, err
		}
		n, err := strconv.ParseFloat(strings.TrimSpace(str), 64)
		if err != nil || math.IsNaN(n) || math.IsInf(n, 0) || n != math.Trunc(n) {
			return nil, fmt.Errorf("invalid %s", key)
		}
		fields[key] = json.RawMessage(strconv.FormatFloat(n, 'f', -1, 64))
	}
	return json.Marshal(fields)
}
func (p *Payload) UnmarshalJSON(data []byte) error {
	type plain Payload
	normalized, err := normalizeNumbers(data, "port", "threads", "timeoutMs", "latencyLimit")
	if err != nil {
		return err
	}
	return json.Unmarshal(normalized, (*plain)(p))
}
func (t *Target) UnmarshalJSON(data []byte) error {
	type plain Target
	normalized, err := normalizeNumbers(data, "port")
	if err != nil {
		return err
	}
	return json.Unmarshal(normalized, (*plain)(t))
}

type Result struct {
	IP           string  `json:"ip"`
	Port         int     `json:"port"`
	TCPMs        int64   `json:"tcpMs"`
	TCPSamplesMs []int64 `json:"tcpSamplesMs,omitempty"`
	TLSMs        int64   `json:"tlsMs"`
	HTTPMs       int64   `json:"httpMs"`
	Latency      int64   `json:"latency"`
	Colo         string  `json:"colo"`
	Loc          string  `json:"loc"`
	Status       int     `json:"status"`
	OK           bool    `json:"ok"`
	Error        string  `json:"error"`
	TS           int64   `json:"ts"`
	Host         string  `json:"host"`
}

func normalize(p Payload, defaultPort int) []Target {
	var out []Target
	port := p.Port
	if port == 0 {
		port = defaultPort
	}
	seen := map[Target]bool{}
	add := func(t Target) {
		if t.IP == "" {
			return
		}
		if t.Host == "" {
			t.Host = t.IP
		}
		if t.Port == 0 {
			t.Port = port
		}
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	if len(p.Targets) > 0 {
		for _, raw := range p.Targets {
			var ip string
			if json.Unmarshal(raw, &ip) == nil {
				add(Target{IP: ip})
				continue
			}
			var t Target
			if json.Unmarshal(raw, &t) == nil {
				add(t)
			}
		}
	} else {
		for _, ip := range p.IPs {
			add(Target{IP: ip})
		}
	}
	return out
}
func choose(v, fallback int) int {
	if v == 0 {
		return fallback
	}
	return v
}
