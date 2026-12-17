package main

import "log"

// debugf writes to the standard logger only when debug output is enabled.
func debugf(cfg Config, format string, args ...any) {
	if cfg.Debug {
		log.Printf("[DEBUG] "+format, args...)
	}
}
