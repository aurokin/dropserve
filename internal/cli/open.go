package cli

import (
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"time"

	"dropserve/internal/config"
	"dropserve/internal/control"
)

const (
	defaultBaseURL     = "http://127.0.0.1:8080"
	defaultOpenMinutes = 15
)

func RunOpen(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("open", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var reusable bool
	var minutes int
	var portOverride int
	fs.IntVar(&minutes, "minutes", defaultOpenMinutes, "Minutes to keep portal open")
	fs.IntVar(&minutes, "m", defaultOpenMinutes, "Alias for --minutes")
	fs.BoolVar(&reusable, "reusable", false, "Allow multiple claims")
	fs.BoolVar(&reusable, "reuseable", false, "Alias for --reusable")
	fs.BoolVar(&reusable, "r", false, "Alias for --reusable")
	policy := fs.String("policy", "overwrite", "Default conflict policy: overwrite or autorename")
	hostOverride := fs.String("host", "", "Override LAN host/IP for printed link")
	fs.IntVar(&portOverride, "port", 0, "Override server port for control call + printed link")

	if err := fs.Parse(args); err != nil {
		return err
	}

	policyValue := strings.ToLower(strings.TrimSpace(*policy))
	if policyValue != "overwrite" && policyValue != "autorename" {
		return fmt.Errorf("policy must be overwrite or autorename")
	}

	destAbs, err := canonicalizeCwd()
	if err != nil {
		return fmt.Errorf("resolve destination: %w", err)
	}

	baseURL := resolveBaseURL(portOverride)

	request := control.CreatePortalRequest{
		DestAbs:              destAbs,
		OpenMinutes:          minutes,
		Reusable:             reusable,
		DefaultPolicy:        policyValue,
		AutorenameOnConflict: policyValue == "autorename",
	}

	response, err := createPortal(baseURL, request)
	if err != nil {
		return err
	}

	host, err := resolveHost(*hostOverride)
	if err != nil {
		fmt.Fprintf(stderr, "warning: %v; falling back to 127.0.0.1\n", err)
		host = "127.0.0.1"
	}

	port := publicPortFromEnv(portOverride)
	link := formatPortalURL(host, port, response.PortalID)
	fmt.Fprintln(stdout, link)
	if host != "localhost" {
		localLink := formatPortalURL("localhost", port, response.PortalID)
		fmt.Fprintln(stdout, localLink)
	}
	return nil
}

func canonicalizeCwd() (string, error) {
	cwd, err := os.Getwd()
	if err != nil {
		return "", err
	}

	abs, err := filepath.Abs(cwd)
	if err != nil {
		return "", err
	}

	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", err
	}

	return resolved, nil
}

// resolveBaseURL returns the base URL for the control API. Precedence:
//  1. --port — an explicit per-invocation port; the printed link uses it too, so
//     it wins over the ambient env URLs to keep the link and control target on
//     the same server.
//  2. DROPSERVE_CONTROL_URL — explicit control endpoint, used verbatim.
//  3. DROPSERVE_URL — legacy control-endpoint override, used verbatim.
//  4. derived from the public port via config.PublicPort
//     (DROPSERVE_ADDR/DROPSERVE_PUBLIC_ADDR/DROPSERVE_PORT) as the loopback
//     control port (public port + 1; see config.ControlAddr).
//
// Deriving from the same public-port source the server binds keeps the CLI and
// server pointed at the same control port. config.ControlAddr always returns a
// clean loopback host:port, so the derived forms just need the http:// prefix.
func resolveBaseURL(portOverride int) string {
	if portOverride > 0 {
		return "http://" + config.ControlAddr(config.PublicPort(portOverride))
	}
	if raw := strings.TrimSpace(os.Getenv("DROPSERVE_CONTROL_URL")); raw != "" {
		return normalizeBaseURL(raw)
	}
	if raw := strings.TrimSpace(os.Getenv("DROPSERVE_URL")); raw != "" {
		return normalizeBaseURL(raw)
	}
	return "http://" + config.ControlAddr(config.PublicPort(0))
}

func normalizeBaseURL(raw string) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return defaultBaseURL
	}

	if strings.HasPrefix(trimmed, "http://") || strings.HasPrefix(trimmed, "https://") {
		if parsed, err := url.Parse(trimmed); err == nil {
			if parsed.Hostname() == "0.0.0.0" {
				parsed.Host = "127.0.0.1" + portSuffix(parsed.Port())
				return strings.TrimRight(parsed.String(), "/")
			}
		}
		return strings.TrimRight(trimmed, "/")
	}

	trimmed = strings.TrimRight(trimmed, "/")
	if host, port, err := net.SplitHostPort(trimmed); err == nil {
		if host == "0.0.0.0" {
			return "http://127.0.0.1:" + port
		}
		return "http://" + trimmed
	}

	if trimmed == "0.0.0.0" {
		return "http://127.0.0.1"
	}

	return "http://" + trimmed
}

func portSuffix(port string) string {
	if port == "" {
		return ""
	}
	return ":" + port
}

func createPortal(baseURL string, payload control.CreatePortalRequest) (control.CreatePortalResponse, error) {
	endpoint := strings.TrimRight(baseURL, "/") + "/api/control/portals"
	body, err := json.Marshal(payload)
	if err != nil {
		return control.CreatePortalResponse{}, fmt.Errorf("encode request: %w", err)
	}

	request, err := http.NewRequest(http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return control.CreatePortalResponse{}, fmt.Errorf("build request: %w", err)
	}
	request.Header.Set("Content-Type", "application/json")

	client := &http.Client{Timeout: 10 * time.Second}
	resp, err := client.Do(request)
	if err != nil {
		return control.CreatePortalResponse{}, fmt.Errorf("control api request failed: %w", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		bodyBytes, _ := io.ReadAll(resp.Body)
		message := strings.TrimSpace(string(bodyBytes))
		if message == "" {
			message = resp.Status
		}
		return control.CreatePortalResponse{}, fmt.Errorf("control api error: %s", message)
	}

	var response control.CreatePortalResponse
	if err := json.NewDecoder(resp.Body).Decode(&response); err != nil {
		return control.CreatePortalResponse{}, fmt.Errorf("decode response: %w", err)
	}

	return response, nil
}

func resolveHost(override string) (string, error) {
	if strings.TrimSpace(override) != "" {
		return strings.TrimSpace(override), nil
	}

	ip, err := DetectPrimaryIPv4()
	if err != nil {
		return "", err
	}

	return ip.String(), nil
}

// publicPortFromEnv resolves the public port for the printed link, using the
// same source the server binds (config.PublicAddr) so the link, the server's
// public listener, and the derived control port all agree.
func publicPortFromEnv(portOverride int) int {
	return config.PublicPort(portOverride)
}

func formatPortalURL(host string, port int, portalID string) string {
	if port == 80 {
		return fmt.Sprintf("http://%s/p/%s", host, portalID)
	}

	return fmt.Sprintf("http://%s:%d/p/%s", host, port, portalID)
}
