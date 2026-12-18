package main

import (
	"errors"
	"flag"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"
)

const version = "1.1.0"

func main() {
	c, err := parseConfig(os.Args[1:])
	if errors.Is(err, flag.ErrHelp) {
		return
	}
	if err != nil {
		os.Exit(2)
	}
	if c.ListenPort < 1 || c.ListenPort > 65535 {
		log.Fatal("监听端口无效")
	}
	if c.ProxyAddress != "" || c.ProxyAPI != "" {
		pool, err := newProxyPool(c.ProxyAddress, c.ProxyAPI)
		if err != nil {
			log.Fatal(err)
		}
		c.proxyPool = pool
		log.Print("代理池已启用：扫描、延迟和下载均通过代理")
	}
	address := net.JoinHostPort(c.ListenHost, strconv.Itoa(c.ListenPort))
	ln, err := net.Listen("tcp", address)
	if err != nil {
		log.Fatalf("无法监听 %s：%v", address, err)
	}
	log.Printf("kgcfip 本地测速 Agent v%s，服务已启动：http://%s", version, ln.Addr())
	debugf(c, "调试日志已开启，监听地址=%s 并发=%d 超时=%dms 延迟上限=%dms", address, c.Threads, c.TimeoutMs, c.LatencyLimit)
	server := &http.Server{Handler: &Server{cfg: c}, ReadHeaderTimeout: 10 * time.Second}
	log.Fatal(server.Serve(ln))
}
