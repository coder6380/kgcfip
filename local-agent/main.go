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
		log.Fatal("[ERROR] 监听端口无效")
	}
	if c.ProxyAddress != "" || c.ProxyAPI != "" {
		pool, err := newProxyPool(c.ProxyAddress, c.ProxyAPI)
		if err != nil {
			log.Fatalf("[ERROR] 代理池初始化失败：%v", err)
		}
		c.proxyPool = pool
		infof("代理池已启用 | 已获取 %d 个代理 | 扫描、延迟和下载通过代理", len(pool.entries))
	}
	address := net.JoinHostPort(c.ListenHost, strconv.Itoa(c.ListenPort))
	ln, err := net.Listen("tcp", address)
	if err != nil {
		log.Fatalf("[ERROR] 无法监听 %s：%v", address, err)
	}
	infof("本地测速服务已启动 | 版本：%s | 监听地址：%s | 调试日志：%s", version, ln.Addr(), enabledText(c.Debug))
	debugf(c, "服务配置 | 监听地址：%s | 并发数：%d | 超时：%d毫秒 | 延迟上限：%d毫秒", address, c.Threads, c.TimeoutMs, c.LatencyLimit)
	server := &http.Server{Handler: &Server{cfg: c}, ReadHeaderTimeout: 10 * time.Second}
	log.Fatalf("[ERROR] 服务停止：%v", server.Serve(ln))
}
