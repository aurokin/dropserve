package control

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"os"
	"strings"
	"time"

	"dropserve/internal/pathsafe"
)

type Server struct {
	store  *Store
	logger *log.Logger
}

type errorResponse struct {
	Error string `json:"error"`
}

type requestIDKey struct{}

func NewServer(store *Store, logger *log.Logger) *Server {
	return &Server{store: store, logger: logger}
}

func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("/api/control/health", s.handleHealth)
	mux.HandleFunc("/api/control/portals", s.handleCreatePortal)
	return s.withRequestID(mux)
}

func (s *Server) handleHealth(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeJSON(w, http.StatusMethodNotAllowed, errorResponse{Error: "method not allowed"})
		return
	}

	writeJSON(w, http.StatusOK, map[string]string{"status": "ok"})
}

func (s *Server) handleCreatePortal(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, http.StatusMethodNotAllowed, errorResponse{Error: "method not allowed"})
		return
	}

	var req CreatePortalRequest
	decoder := json.NewDecoder(r.Body)
	decoder.DisallowUnknownFields()
	if err := decoder.Decode(&req); err != nil {
		writeJSON(w, http.StatusBadRequest, errorResponse{Error: "invalid json"})
		return
	}

	if strings.TrimSpace(req.DestAbs) == "" {
		writeJSON(w, http.StatusBadRequest, errorResponse{Error: "dest_abs required"})
		return
	}

	policy, err := NormalizePolicy(req.DefaultPolicy)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, errorResponse{Error: err.Error()})
		return
	}

	mode, hostRelpath, hostSize, hostFileInfo, err := s.resolveMode(req)
	if err != nil {
		writeJSON(w, http.StatusBadRequest, errorResponse{Error: err.Error()})
		return
	}

	portal, err := s.store.CreatePortal(CreatePortalInput{
		DestAbs:              req.DestAbs,
		OpenMinutes:          req.OpenMinutes,
		Reusable:             req.Reusable,
		DefaultPolicy:        policy,
		AutorenameOnConflict: req.AutorenameOnConflict,
		Mode:                 mode,
		HostRelpath:          hostRelpath,
		HostSize:             hostSize,
		HostFileInfo:         hostFileInfo,
	})
	if err != nil {
		writeJSON(w, http.StatusInternalServerError, errorResponse{Error: "failed to create portal"})
		return
	}

	resp := CreatePortalResponse{
		PortalID:  portal.ID,
		ExpiresAt: portal.OpenUntil.Format(time.RFC3339),
		Mode:      string(portal.Mode),
	}

	writeJSON(w, http.StatusOK, resp)
}

// resolveMode validates the requested portal mode. For host portals it confirms
// the named file exists under DestAbs and returns its size plus its FileInfo,
// pinned at creation so downloads can detect a later file/dir swap.
func (s *Server) resolveMode(req CreatePortalRequest) (PortalMode, string, int64, os.FileInfo, error) {
	mode := PortalMode(strings.TrimSpace(strings.ToLower(req.Mode)))
	if mode == "" || mode == PortalModeUpload {
		return PortalModeUpload, "", 0, nil, nil
	}
	if mode != PortalModeHost {
		return "", "", 0, nil, errors.New("mode must be upload or host")
	}

	relpath, err := pathsafe.SanitizeRelpath(req.HostRelpath)
	if err != nil {
		return "", "", 0, nil, errors.New("invalid host file")
	}
	finalAbs, err := pathsafe.JoinAndVerify(req.DestAbs, relpath)
	if err != nil {
		return "", "", 0, nil, errors.New("invalid host file")
	}
	info, err := os.Stat(finalAbs)
	if err != nil {
		return "", "", 0, nil, errors.New("host file not found")
	}
	if !info.Mode().IsRegular() {
		return "", "", 0, nil, errors.New("host target must be a regular file")
	}
	return PortalModeHost, relpath, info.Size(), info, nil
}

func (s *Server) withRequestID(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requestID := r.Header.Get("X-Request-Id")
		if requestID == "" {
			requestID = newRequestID()
		}

		ctx := context.WithValue(r.Context(), requestIDKey{}, requestID)
		w.Header().Set("X-Request-Id", requestID)
		s.logger.Printf("request_id=%s method=%s path=%s", requestID, r.Method, r.URL.Path)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func newRequestID() string {
	return "r_" + time.Now().UTC().Format("20060102T150405.000000000")
}

func NormalizePolicy(policy string) (string, error) {
	trimmed := strings.TrimSpace(strings.ToLower(policy))
	if trimmed == "" {
		return "overwrite", nil
	}

	switch trimmed {
	case "overwrite", "autorename":
		return trimmed, nil
	default:
		return "", errors.New("policy must be overwrite or autorename")
	}
}

func writeJSON(w http.ResponseWriter, status int, payload interface{}) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}
