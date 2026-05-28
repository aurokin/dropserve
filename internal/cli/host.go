package cli

import (
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"dropserve/internal/control"
)

const defaultHostMinutes = 60

// RunHost opens a host portal that serves a single file for download over the
// LAN link, then prints the /d/<id> URL.
func RunHost(args []string, stdout, stderr io.Writer) error {
	fs := flag.NewFlagSet("host", flag.ContinueOnError)
	fs.SetOutput(stderr)

	var minutes int
	var portOverride int
	fs.IntVar(&minutes, "minutes", defaultHostMinutes, "Minutes to keep the download link open")
	fs.IntVar(&minutes, "m", defaultHostMinutes, "Alias for --minutes")
	hostOverride := fs.String("host", "", "Override LAN host/IP for printed link")
	fs.IntVar(&portOverride, "port", 0, "Override server port for control call + printed link")

	if err := fs.Parse(args); err != nil {
		return err
	}

	target := strings.TrimSpace(fs.Arg(0))
	if target == "" {
		return fmt.Errorf("usage: dropserve host [--minutes N] [--host HOST] [--port N] <file>")
	}

	destAbs, relpath, err := canonicalizeFile(target)
	if err != nil {
		return err
	}

	baseURL := resolveBaseURL(portOverride)

	request := control.CreatePortalRequest{
		DestAbs:       destAbs,
		OpenMinutes:   minutes,
		DefaultPolicy: "overwrite",
		Mode:          "host",
		HostRelpath:   relpath,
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
	fmt.Fprintln(stdout, formatDownloadURL(host, port, response.PortalID))
	if host != "localhost" {
		fmt.Fprintln(stdout, formatDownloadURL("localhost", port, response.PortalID))
	}
	return nil
}

// canonicalizeFile resolves a file path to its absolute parent directory plus
// base name, verifying the target is an existing regular file.
func canonicalizeFile(target string) (string, string, error) {
	abs, err := filepath.Abs(target)
	if err != nil {
		return "", "", fmt.Errorf("resolve file: %w", err)
	}
	resolved, err := filepath.EvalSymlinks(abs)
	if err != nil {
		return "", "", fmt.Errorf("resolve file: %w", err)
	}
	info, err := os.Stat(resolved)
	if err != nil {
		return "", "", fmt.Errorf("resolve file: %w", err)
	}
	if !info.Mode().IsRegular() {
		return "", "", fmt.Errorf("host target must be a regular file")
	}
	return filepath.Dir(resolved), filepath.Base(resolved), nil
}

func formatDownloadURL(host string, port int, portalID string) string {
	// Bracket IPv6 literals (e.g. ::1) so the printed URL is valid.
	if strings.Contains(host, ":") {
		host = "[" + host + "]"
	}
	if port == 80 {
		return fmt.Sprintf("http://%s/d/%s", host, portalID)
	}
	return fmt.Sprintf("http://%s:%d/d/%s", host, port, portalID)
}
