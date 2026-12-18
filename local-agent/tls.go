package main

import "crypto/tls"

// 默认使用系统根证书，并验证请求的 SNI 主机名。
func tlsConfig(c Config) *tls.Config {
	return &tls.Config{ServerName: c.SNI, RootCAs: c.rootCAs, NextProtos: []string{"http/1.1"}}
}
