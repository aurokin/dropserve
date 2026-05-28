package publicapi

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	mrand "math/rand"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strconv"
	"testing"
	"time"

	"dropserve/internal/control"
)

// This file is the committed large-file / failure-mode harness for AUR-33. It
// drives the real public HTTP handlers in-process against streamed, never
// fully-buffered payloads, so it doubles as the integrity and resilience
// regression suite.
//
// Payload size for the streaming test scales with the environment:
//   - default:               64 MiB
//   - `go test -short`:       8 MiB
//   - DROPSERVE_TEST_LARGE_BYTES=<n>  overrides exactly (use this for the
//     documented 1/5/15/25 GB matrix, e.g. 26843545600 for 25 GiB).

func largePayloadBytes(t *testing.T) int64 {
	t.Helper()
	if raw := os.Getenv("DROPSERVE_TEST_LARGE_BYTES"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 64)
		if err != nil || n <= 0 {
			t.Fatalf("invalid DROPSERVE_TEST_LARGE_BYTES=%q", raw)
		}
		return n
	}
	if testing.Short() {
		return 8 << 20
	}
	return 64 << 20
}

// seededReader emits exactly `remaining` deterministic pseudo-random bytes so a
// payload's checksum can be recomputed without ever holding it in memory.
type seededReader struct {
	r         *mrand.Rand
	remaining int64
}

func newSeededReader(seed, size int64) *seededReader {
	return &seededReader{r: mrand.New(mrand.NewSource(seed)), remaining: size}
}

func (s *seededReader) Read(p []byte) (int, error) {
	if s.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if int64(n) > s.remaining {
		n = int(s.remaining)
	}
	_, _ = s.r.Read(p[:n])
	s.remaining -= int64(n)
	return n, nil
}

func seededSHA(seed, size int64) string {
	h := sha256.New()
	_, _ = io.Copy(h, newSeededReader(seed, size))
	return hex.EncodeToString(h.Sum(nil))
}

func fileSHA(t *testing.T, path string) string {
	t.Helper()
	f, err := os.Open(path)
	if err != nil {
		t.Fatalf("open %s: %v", path, err)
	}
	defer f.Close()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		t.Fatalf("hash %s: %v", path, err)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func newTestServer(t *testing.T) (*httptest.Server, *control.Store, string) {
	t.Helper()
	dest := t.TempDir()
	store := control.NewStore()
	srv := httptest.NewServer(NewServer(store, log.New(io.Discard, "", 0)).Handler())
	t.Cleanup(srv.Close)
	return srv, store, dest
}

func newUploadPortal(t *testing.T, store *control.Store, dest string) control.Portal {
	t.Helper()
	portal, err := store.CreatePortal(control.CreatePortalInput{
		DestAbs:       dest,
		Reusable:      true, // reusable portals skip the per-client token
		DefaultPolicy: "overwrite",
		OpenMinutes:   60,
	})
	if err != nil {
		t.Fatalf("create portal: %v", err)
	}
	return portal
}

// initUpload performs the init handshake and returns the PUT URL. clientSHA of
// "" is sent as JSON null (no integrity assertion requested).
func initUpload(t *testing.T, srv *httptest.Server, portalID, uploadID, relpath string, size int64, clientSHA string) (int, string) {
	t.Helper()
	shaField := "null"
	if clientSHA != "" {
		shaField = strconv.Quote(clientSHA)
	}
	body := fmt.Sprintf(`{"upload_id":%q,"relpath":%q,"size":%d,"client_sha256":%s,"policy":"overwrite"}`,
		uploadID, relpath, size, shaField)
	resp, err := http.Post(srv.URL+"/api/portals/"+portalID+"/uploads", "application/json", bytes.NewReader([]byte(body)))
	if err != nil {
		t.Fatalf("init upload: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return resp.StatusCode, ""
	}
	var out InitUploadResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("decode init: %v", err)
	}
	return resp.StatusCode, out.PutURL
}

func putUpload(t *testing.T, srv *httptest.Server, putURL string, size int64, body io.Reader) (*http.Response, error) {
	t.Helper()
	req, err := http.NewRequest(http.MethodPut, srv.URL+putURL, body)
	if err != nil {
		t.Fatalf("build put: %v", err)
	}
	req.ContentLength = size
	return http.DefaultClient.Do(req)
}

func TestUploadIntegrityStreaming(t *testing.T) {
	size := largePayloadBytes(t)
	t.Logf("streaming upload integrity test with payload=%d bytes (override via DROPSERVE_TEST_LARGE_BYTES)", size)
	srv, store, dest := newTestServer(t)
	portal := newUploadPortal(t, store, dest)

	const seed = 0x5eed
	want := seededSHA(seed, size)

	status, putURL := initUpload(t, srv, portal.ID, "u-large", "big/payload.bin", size, "")
	if status != http.StatusOK {
		t.Fatalf("init status = %d, want 200", status)
	}

	runtime.GC()
	var before runtime.MemStats
	runtime.ReadMemStats(&before)

	resp, err := putUpload(t, srv, putURL, size, newSeededReader(seed, size))
	if err != nil {
		t.Fatalf("put upload: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("put status = %d, want 200", resp.StatusCode)
	}
	var commit UploadCommitResponse
	if err := json.NewDecoder(resp.Body).Decode(&commit); err != nil {
		t.Fatalf("decode commit: %v", err)
	}

	runtime.GC()
	var after runtime.MemStats
	runtime.ReadMemStats(&after)
	heapDelta := int64(after.HeapAlloc) - int64(before.HeapAlloc)
	// Streaming to disk must not buffer the whole file. Allow generous slack
	// for transport buffers but fail if anywhere near the payload size.
	if heapDelta > size/2 {
		t.Errorf("heap grew by %d bytes for a %d-byte upload; not streaming?", heapDelta, size)
	}
	t.Logf("heap delta across %d-byte upload: %d bytes", size, heapDelta)

	if commit.ServerSHA256 != want {
		t.Errorf("server sha = %s, want %s", commit.ServerSHA256, want)
	}
	got := fileSHA(t, filepath.Join(dest, "big", "payload.bin"))
	if got != want {
		t.Errorf("on-disk sha = %s, want %s", got, want)
	}
}

func TestClientHashRejectsCorruption(t *testing.T) {
	srv, store, dest := newTestServer(t)
	portal := newUploadPortal(t, store, dest)

	payload := []byte("the quick brown fox jumps over the lazy dog")
	sum := sha256.Sum256(payload)
	correct := hex.EncodeToString(sum[:])
	wrong := "0000000000000000000000000000000000000000000000000000000000000000"

	// Correct hash commits.
	_, putURL := initUpload(t, srv, portal.ID, "u-ok", "ok.txt", int64(len(payload)), correct)
	resp, err := putUpload(t, srv, putURL, int64(len(payload)), bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("put ok: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("correct-hash put status = %d, want 200", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(dest, "ok.txt")); err != nil {
		t.Fatalf("ok.txt not committed: %v", err)
	}

	// Wrong hash is rejected and nothing is committed.
	_, putURL = initUpload(t, srv, portal.ID, "u-bad", "bad.txt", int64(len(payload)), wrong)
	resp, err = putUpload(t, srv, putURL, int64(len(payload)), bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("put bad: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("wrong-hash put status = %d, want 400", resp.StatusCode)
	}
	if _, err := os.Stat(filepath.Join(dest, "bad.txt")); !os.IsNotExist(err) {
		t.Errorf("bad.txt should not exist after sha mismatch, stat err = %v", err)
	}
}

func TestSizeMismatchRejected(t *testing.T) {
	srv, store, dest := newTestServer(t)
	portal := newUploadPortal(t, store, dest)

	payload := []byte("declared larger than actual")
	declared := int64(len(payload) + 100)
	_, putURL := initUpload(t, srv, portal.ID, "u-size", "size.txt", declared, "")
	// Send the declared content length but a shorter body; the server must
	// reject rather than commit a truncated file.
	resp, err := putUpload(t, srv, putURL, declared, bytes.NewReader(payload))
	if err == nil {
		defer resp.Body.Close()
		if resp.StatusCode == http.StatusOK {
			t.Fatalf("size-mismatch upload unexpectedly committed")
		}
	}
	if _, err := os.Stat(filepath.Join(dest, "size.txt")); !os.IsNotExist(err) {
		t.Errorf("size.txt should not exist after size mismatch, stat err = %v", err)
	}
}

func TestMaxUploadBytesRejected(t *testing.T) {
	t.Setenv("DROPSERVE_MAX_UPLOAD_BYTES", "1024")
	srv, store, dest := newTestServer(t) // NewServer reads the env at construction
	portal := newUploadPortal(t, store, dest)

	status, _ := initUpload(t, srv, portal.ID, "u-big", "big.txt", 4096, "")
	if status != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized init status = %d, want 413", status)
	}

	// A file within the limit still works.
	payload := bytes.Repeat([]byte("x"), 512)
	_, putURL := initUpload(t, srv, portal.ID, "u-small", "small.txt", int64(len(payload)), "")
	resp, err := putUpload(t, srv, putURL, int64(len(payload)), bytes.NewReader(payload))
	if err != nil {
		t.Fatalf("put small: %v", err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("within-limit put status = %d, want 200", resp.StatusCode)
	}
}

// errReader yields `good` bytes then fails, simulating a network drop / client
// kill partway through a transfer.
type errReader struct {
	good int
}

func (e *errReader) Read(p []byte) (int, error) {
	if e.good <= 0 {
		return 0, io.ErrUnexpectedEOF
	}
	n := len(p)
	if n > e.good {
		n = e.good
	}
	for i := 0; i < n; i++ {
		p[i] = 'a'
	}
	e.good -= n
	return n, nil
}

func TestNetworkDropMidUpload(t *testing.T) {
	srv, store, dest := newTestServer(t)
	portal := newUploadPortal(t, store, dest)

	declared := int64(1 << 20) // 1 MiB declared, but the body dies after 4 KiB
	_, putURL := initUpload(t, srv, portal.ID, "u-drop", "drop.bin", declared, "")
	resp, err := putUpload(t, srv, putURL, declared, &errReader{good: 4096})
	if err == nil && resp != nil {
		resp.Body.Close()
	}

	// The upload must end up failed and leave nothing committed or half-written.
	deadline := time.Now().Add(2 * time.Second)
	for {
		upload, getErr := store.GetUpload("u-drop")
		if getErr == nil && upload.Status == control.UploadFailed {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("upload did not reach failed state; err=%v status=%v", getErr, upload.Status)
		}
		time.Sleep(20 * time.Millisecond)
	}
	if _, err := os.Stat(filepath.Join(dest, "drop.bin")); !os.IsNotExist(err) {
		t.Errorf("drop.bin should not exist after a dropped upload, stat err = %v", err)
	}
	partPath := filepath.Join(dest, ".dropserve_tmp", portal.ID, "uploads", "u-drop.part")
	if _, err := os.Stat(partPath); !os.IsNotExist(err) {
		t.Errorf("temp .part should be cleaned up after failure, stat err = %v", err)
	}
}

func TestHostDownloadRejectsSymlinkEscape(t *testing.T) {
	srv, store, _ := newTestServer(t)

	hostDir := t.TempDir()
	secretDir := t.TempDir()
	secret := filepath.Join(secretDir, "secret.txt")
	if err := os.WriteFile(secret, []byte("top secret"), 0o644); err != nil {
		t.Fatalf("write secret: %v", err)
	}
	// Create the hosted file legitimately, then swap it for a symlink pointing
	// outside the hosted directory (simulating a writer in DestAbs after create).
	hosted := filepath.Join(hostDir, "shared.txt")
	if err := os.WriteFile(hosted, []byte("benign"), 0o644); err != nil {
		t.Fatalf("write hosted: %v", err)
	}
	pinned, err := os.Stat(hosted)
	if err != nil {
		t.Fatalf("resolve hosted: %v", err)
	}
	portal, err := store.CreatePortal(control.CreatePortalInput{
		DestAbs:      hostDir,
		Mode:         control.PortalModeHost,
		HostRelpath:  "shared.txt",
		HostSize:     6,
		HostFileInfo: pinned,
		OpenMinutes:  60,
	})
	if err != nil {
		t.Fatalf("create host portal: %v", err)
	}
	if err := os.Remove(hosted); err != nil {
		t.Fatalf("remove hosted: %v", err)
	}
	if err := os.Symlink(secret, hosted); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	resp, err := http.Get(srv.URL + "/api/portals/" + portal.ID + "/download")
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("symlink escape served content: %q", string(body))
	}
	if bytes.Contains(body, []byte("top secret")) {
		t.Fatalf("leaked secret file contents")
	}
}

func TestHostPortalRejectsUploadEndpoints(t *testing.T) {
	srv, store, _ := newTestServer(t)
	hostDir := t.TempDir()
	hosted := filepath.Join(hostDir, "f.txt")
	if err := os.WriteFile(hosted, []byte("hi"), 0o644); err != nil {
		t.Fatalf("write hosted: %v", err)
	}
	pinned, err := os.Stat(hosted)
	if err != nil {
		t.Fatalf("resolve hosted: %v", err)
	}
	portal, err := store.CreatePortal(control.CreatePortalInput{
		DestAbs:      hostDir,
		Mode:         control.PortalModeHost,
		HostRelpath:  "f.txt",
		HostSize:     2,
		HostFileInfo: pinned,
		OpenMinutes:  60,
	})
	if err != nil {
		t.Fatalf("create host portal: %v", err)
	}

	base := srv.URL + "/api/portals/" + portal.ID
	cases := []struct{ name, path, body string }{
		{"claim", "/claim", "{}"},
		{"preflight", "/preflight", `{"items":[]}`},
		{"close", "/close", "{}"},
	}
	for _, c := range cases {
		resp, err := http.Post(base+c.path, "application/json", bytes.NewReader([]byte(c.body)))
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Errorf("%s on host portal = %d, want 404", c.name, resp.StatusCode)
		}
	}
}

func TestHostDownloadRejectsDirectorySwap(t *testing.T) {
	srv, store, _ := newTestServer(t)

	root := t.TempDir()
	shareDir := filepath.Join(root, "share")
	if err := os.Mkdir(shareDir, 0o755); err != nil {
		t.Fatalf("mkdir share: %v", err)
	}
	hosted := filepath.Join(shareDir, "data.txt")
	if err := os.WriteFile(hosted, []byte("benign"), 0o644); err != nil {
		t.Fatalf("write hosted: %v", err)
	}
	pinned, err := os.Stat(hosted)
	if err != nil {
		t.Fatalf("resolve hosted: %v", err)
	}

	secretDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(secretDir, "data.txt"), []byte("top secret"), 0o644); err != nil {
		t.Fatalf("write secret: %v", err)
	}

	portal, err := store.CreatePortal(control.CreatePortalInput{
		DestAbs:      shareDir,
		Mode:         control.PortalModeHost,
		HostRelpath:  "data.txt",
		HostSize:     6,
		HostFileInfo: pinned,
		OpenMinutes:  60,
	})
	if err != nil {
		t.Fatalf("create host portal: %v", err)
	}

	// Swap the entire hosted directory for a symlink to the secrets directory.
	if err := os.RemoveAll(shareDir); err != nil {
		t.Fatalf("remove share: %v", err)
	}
	if err := os.Symlink(secretDir, shareDir); err != nil {
		t.Fatalf("symlink dir: %v", err)
	}

	resp, err := http.Get(srv.URL + "/api/portals/" + portal.ID + "/download")
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode == http.StatusOK {
		t.Fatalf("directory swap served content: %q", string(body))
	}
	if bytes.Contains(body, []byte("top secret")) {
		t.Fatalf("leaked secret file contents via directory swap")
	}
}

func TestHostDownloadIntegrityAndRange(t *testing.T) {
	srv, store, _ := newTestServer(t)

	// Write a file to host and create a host portal pointing at it.
	hostDir := t.TempDir()
	const seed, size = 0xabcd, int64(3 << 20)
	hostFile := filepath.Join(hostDir, "shared.bin")
	f, err := os.Create(hostFile)
	if err != nil {
		t.Fatalf("create host file: %v", err)
	}
	if _, err := io.Copy(f, newSeededReader(seed, size)); err != nil {
		t.Fatalf("write host file: %v", err)
	}
	f.Close()
	want := seededSHA(seed, size)

	pinned, err := os.Stat(hostFile)
	if err != nil {
		t.Fatalf("resolve host file: %v", err)
	}
	portal, err := store.CreatePortal(control.CreatePortalInput{
		DestAbs:      hostDir,
		Mode:         control.PortalModeHost,
		HostRelpath:  "shared.bin",
		HostSize:     size,
		HostFileInfo: pinned,
		OpenMinutes:  60,
	})
	if err != nil {
		t.Fatalf("create host portal: %v", err)
	}

	// Hosted metadata.
	resp, err := http.Get(srv.URL + "/api/portals/" + portal.ID + "/hosted")
	if err != nil {
		t.Fatalf("hosted info: %v", err)
	}
	var info HostedInfoResponse
	json.NewDecoder(resp.Body).Decode(&info)
	resp.Body.Close()
	if info.Filename != "shared.bin" || info.Size != size {
		t.Errorf("hosted info = %+v, want filename=shared.bin size=%d", info, size)
	}

	// Full download integrity.
	resp, err = http.Get(srv.URL + "/api/portals/" + portal.ID + "/download")
	if err != nil {
		t.Fatalf("download: %v", err)
	}
	if cd := resp.Header.Get("Content-Disposition"); cd == "" {
		t.Errorf("missing Content-Disposition header")
	}
	h := sha256.New()
	io.Copy(h, resp.Body)
	resp.Body.Close()
	if got := hex.EncodeToString(h.Sum(nil)); got != want {
		t.Errorf("download sha = %s, want %s", got, want)
	}

	// Range request returns 206 with the requested slice.
	req, _ := http.NewRequest(http.MethodGet, srv.URL+"/api/portals/"+portal.ID+"/download", nil)
	req.Header.Set("Range", "bytes=0-99")
	resp, err = http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("range download: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusPartialContent {
		t.Errorf("range status = %d, want 206", resp.StatusCode)
	}
	if len(body) != 100 {
		t.Errorf("range body = %d bytes, want 100", len(body))
	}
}
