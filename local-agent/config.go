package main

import (
	"crypto/x509"
	"flag"
)

type Config struct {
	Debug        bool
	ListenPort   int
	ListenHost   string
	Port         int
	Threads      int
	TimeoutMs    int
	LatencyLimit int
	SNI          string
	HTTPHost     string
	TracePath    string
	rootCAs      *x509.CertPool
	wsHost       string
	ProxyAddress string
	ProxyAPI     string
	proxyPool    *proxyPool
	proxy        *proxyEndpoint
}

func defaults() Config {
	return Config{
		ListenPort:   23456,
		ListenHost:   "0.0.0.0",
		Port:         443,
		Threads:      32,
		TimeoutMs:    2500,
		LatencyLimit: 1000,
		SNI:          "speed.cloudflare.com",
		HTTPHost:     "speed.cloudflare.com",
		TracePath:    "/cdn-cgi/trace",
	}
}

func parseConfig(args []string) (Config, error) {
	cfg := defaults()
	flags := flag.NewFlagSet("kgcfip-agent", flag.ContinueOnError)
	flags.BoolVar(&cfg.Debug, "debug", false, "输出调试日志（默认关闭）")
	flags.IntVar(&cfg.ListenPort, "listen-port", cfg.ListenPort, "监听端口")
	flags.IntVar(&cfg.ListenPort, "listenPort", cfg.ListenPort, "监听端口")
	flags.IntVar(&cfg.ListenPort, "server", cfg.ListenPort, "监听端口")
	flags.StringVar(&cfg.ListenHost, "listen-host", cfg.ListenHost, "监听地址")
	flags.IntVar(&cfg.Port, "port", cfg.Port, "目标端口")
	flags.IntVar(&cfg.Threads, "threads", cfg.Threads, "并发数")
	flags.IntVar(&cfg.Threads, "concurrency", cfg.Threads, "并发数")
	flags.IntVar(&cfg.TimeoutMs, "timeout", cfg.TimeoutMs, "超时毫秒")
	flags.IntVar(&cfg.TimeoutMs, "timeoutMs", cfg.TimeoutMs, "超时毫秒")
	flags.IntVar(&cfg.LatencyLimit, "latencyLimit", cfg.LatencyLimit, "延迟上限")
	flags.IntVar(&cfg.LatencyLimit, "latency-limit", cfg.LatencyLimit, "延迟上限")
	flags.IntVar(&cfg.LatencyLimit, "limit", cfg.LatencyLimit, "延迟上限")
	flags.IntVar(&cfg.LatencyLimit, "latency", cfg.LatencyLimit, "延迟上限")
	flags.StringVar(&cfg.SNI, "sni", cfg.SNI, "TLS SNI")
	flags.StringVar(&cfg.HTTPHost, "httpHost", cfg.HTTPHost, "HTTP Host")
	flags.StringVar(&cfg.HTTPHost, "http-host", cfg.HTTPHost, "HTTP Host")
	flags.StringVar(&cfg.TracePath, "tracePath", cfg.TracePath, "测试路径")
	flags.StringVar(&cfg.ProxyAddress, "proxy", "", "代理地址，多个地址用逗号分隔")
	flags.StringVar(&cfg.ProxyAPI, "proxy-api", "", "代理池 API 地址")
	if err := flags.Parse(args); err != nil {
		return Config{}, err
	}
	return cfg, nil
}
