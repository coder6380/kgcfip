package main

import (
	"log"
	"sync"
	"time"
)

func infof(format string, args ...any)  { log.Printf("[INFO] "+format, args...) }
func warnf(format string, args ...any)  { log.Printf("[WARN] "+format, args...) }
func errorf(format string, args ...any) { log.Printf("[ERROR] "+format, args...) }

func yesNo(value bool) string {
	if value {
		return "是"
	}
	return "否"
}

func enabledText(value bool) string {
	if value {
		return "开启"
	}
	return "关闭"
}

func logErrorText(message string) string {
	if message == "" {
		return "无"
	}
	return message
}

type logNotice struct {
	last       time.Time
	suppressed int
}

type logLimiter struct {
	mu      sync.Mutex
	notices map[string]logNotice
}

func (limiter *logLimiter) warn(key, message string) {
	limiter.mu.Lock()
	defer limiter.mu.Unlock()
	if limiter.notices == nil {
		limiter.notices = make(map[string]logNotice)
	}
	notice := limiter.notices[key]
	if !notice.last.IsZero() && time.Since(notice.last) < 30*time.Second {
		notice.suppressed++
		limiter.notices[key] = notice
		return
	}
	if notice.suppressed > 0 {
		warnf("%s | 上次后重复 %d 次", message, notice.suppressed)
	} else {
		warnf("%s", message)
	}
	limiter.notices[key] = logNotice{last: time.Now()}
}

// debugf 仅在开启调试日志时写入标准日志。
func debugf(cfg Config, format string, args ...any) {
	if cfg.Debug {
		log.Printf("[DEBUG] "+format, args...)
	}
}
