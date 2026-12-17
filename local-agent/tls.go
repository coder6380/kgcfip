package main

import "crypto/tls"

// Use system roots by default and verify the requested SNI hostname.
func tlsConfig(c Config) *tls.Config {
	return &tls.Config{ServerName: c.SNI, RootCAs: c.rootCAs, NextProtos: []string{"http/1.1"}}
}
