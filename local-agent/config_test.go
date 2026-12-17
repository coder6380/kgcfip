package main

import "testing"

func TestConfigUsesDefaultsAndOverrides(t *testing.T) {
	cfg, err := parseConfig([]string{"--listen-port", "23500", "--port", "8443", "--threads", "12"})
	if err != nil {
		t.Fatal(err)
	}
	if cfg.ListenPort != 23500 || cfg.Port != 8443 || cfg.Threads != 12 {
		t.Fatalf("unexpected config: %+v", cfg)
	}
	defaultCfg, err := parseConfig(nil)
	if err != nil || defaultCfg.ListenPort != 23456 || defaultCfg.Port != 443 {
		t.Fatalf("unexpected defaults: %+v, %v", defaultCfg, err)
	}
	targets := normalize(Payload{IPs: []string{"192.0.2.1"}}, cfg.Port)
	if len(targets) != 1 || targets[0].Port != 8443 {
		t.Fatalf("default port not applied: %+v", targets)
	}
}

func TestDebugFlag(t *testing.T) {
	defaultCfg, err := parseConfig(nil)
	if err != nil || defaultCfg.Debug {
		t.Fatalf("debug should be off by default: %+v, %v", defaultCfg, err)
	}
	enabled, err := parseConfig([]string{"--debug"})
	if err != nil || !enabled.Debug {
		t.Fatalf("debug flag not applied: %+v, %v", enabled, err)
	}
	disabled, err := parseConfig([]string{"--debug=false"})
	if err != nil || disabled.Debug {
		t.Fatalf("debug should be disabled: %+v, %v", disabled, err)
	}
}
