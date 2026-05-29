package config

import (
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

const defaultPublicPort = 8080

const (
	defaultTempDirName          = ".dropserve_tmp"
	defaultSweepIntervalSeconds = 120
	defaultPartMaxAgeSeconds    = 600
	defaultPortalIdleMaxSeconds = 1800
)

func TempDirName() string {
	value := strings.TrimSpace(os.Getenv("DROPSERVE_TMP_DIR_NAME"))
	if value == "" {
		return defaultTempDirName
	}
	return value
}

func SweepInterval() time.Duration {
	return durationSecondsFromEnv("DROPSERVE_SWEEP_INTERVAL_SECONDS", defaultSweepIntervalSeconds)
}

func PartMaxAge() time.Duration {
	return durationSecondsFromEnv("DROPSERVE_PART_MAX_AGE_SECONDS", defaultPartMaxAgeSeconds)
}

func PortalIdleMaxAge() time.Duration {
	return durationSecondsFromEnv("DROPSERVE_PORTAL_IDLE_MAX_SECONDS", defaultPortalIdleMaxSeconds)
}

// MaxUploadBytes returns the per-file upload ceiling in bytes. A value of 0
// (the default, and the value used for an unset or invalid env var) means no
// limit, preserving historical behavior.
func MaxUploadBytes() int64 {
	raw := strings.TrimSpace(os.Getenv("DROPSERVE_MAX_UPLOAD_BYTES"))
	if raw == "" {
		return 0
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < 0 {
		return 0
	}
	return value
}

// PublicAddr resolves the address the public listener (`/p/`, `/d/`,
// `/api/portals/*`) binds to. It is the single source of truth for the public
// port, shared by the server (which binds it) and the CLI (which derives the
// control port and the printed link from it) so the two never disagree.
// Precedence: explicit --port override, then DROPSERVE_ADDR, DROPSERVE_PUBLIC_ADDR,
// DROPSERVE_PORT, then 0.0.0.0:8080.
func PublicAddr(override int) string {
	if override > 0 {
		return fmt.Sprintf("0.0.0.0:%d", override)
	}
	addr := strings.TrimSpace(os.Getenv("DROPSERVE_ADDR"))
	if addr == "" {
		addr = strings.TrimSpace(os.Getenv("DROPSERVE_PUBLIC_ADDR"))
	}
	if addr == "" {
		if port := strings.TrimSpace(os.Getenv("DROPSERVE_PORT")); port != "" {
			return "0.0.0.0:" + port
		}
	}
	if addr == "" {
		return fmt.Sprintf("0.0.0.0:%d", defaultPublicPort)
	}
	return normalizeBindAddr(addr)
}

// normalizeBindAddr reduces a configured address to host:port, tolerating a
// URL-form value like "http://0.0.0.0:9000". The server binds this and the CLI
// derives the control port from it (via PublicPort), so both must read the same
// port out of whatever form the user provided.
func normalizeBindAddr(addr string) string {
	if i := strings.Index(addr, "://"); i >= 0 {
		addr = addr[i+len("://"):]
	}
	if i := strings.IndexByte(addr, '/'); i >= 0 {
		addr = addr[:i]
	}
	return addr
}

// PublicPort returns the port component of PublicAddr, falling back to the
// default if the address has no parseable port.
func PublicPort(override int) int {
	_, p, err := net.SplitHostPort(PublicAddr(override))
	if err != nil {
		return defaultPublicPort
	}
	n, err := strconv.Atoi(p)
	if err != nil {
		return defaultPublicPort
	}
	return n
}

// ControlAddr returns the address for the control API (`/api/control/*`). It is
// always on the loopback interface so the control plane is never reachable
// across the LAN — only same-host callers (the CLI, or an SSH session) can
// mint/close portals. That loopback binding is the security property AUR-439
// enforces, so there is deliberately no env override to bind it elsewhere; the
// CLI can still target a non-default endpoint via DROPSERVE_CONTROL_URL without
// changing where the server listens. Both the server (which binds it) and the
// local CLI (which dials it) derive the same 127.0.0.1:<publicPort+1>.
func ControlAddr(publicPort int) string {
	// publicPort+1 keeps the pair adjacent and predictable, but +1 would overflow
	// the valid range when the public port is 65535; step down instead so the
	// server can always bind a real port.
	control := publicPort + 1
	if control > 65535 {
		control = publicPort - 1
	}
	return fmt.Sprintf("127.0.0.1:%d", control)
}

func SweepRoots() []string {
	raw := strings.TrimSpace(os.Getenv("DROPSERVE_SWEEP_ROOTS"))
	if raw == "" {
		cwd, err := os.Getwd()
		if err != nil {
			return nil
		}
		return []string{cwd}
	}

	parts := strings.FieldsFunc(raw, func(r rune) bool {
		return r == os.PathListSeparator
	})

	roots := make([]string, 0, len(parts))
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		abs, err := filepath.Abs(trimmed)
		if err != nil {
			roots = append(roots, filepath.Clean(trimmed))
			continue
		}
		roots = append(roots, abs)
	}

	return roots
}

func durationSecondsFromEnv(name string, defaultSeconds int) time.Duration {
	raw := strings.TrimSpace(os.Getenv(name))
	if raw == "" {
		return time.Duration(defaultSeconds) * time.Second
	}
	value, err := strconv.Atoi(raw)
	if err != nil || value <= 0 {
		return time.Duration(defaultSeconds) * time.Second
	}
	return time.Duration(value) * time.Second
}
