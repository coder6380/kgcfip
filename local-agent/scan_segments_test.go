package main

import "testing"

func TestScanSegmentsSummarizesActualTargets(t *testing.T) {
	targets := []Target{{IP: "192.0.2.1"}, {IP: "192.0.2.45"}, {IP: "198.51.100.10"}, {IP: "2001:db8::1"}}
	want := "192.0.2.0/24 (2 个), 198.51.100.0/24 (1 个), 2001:db8::/64 (1 个)"
	if got := scanSegments(targets); got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
}
