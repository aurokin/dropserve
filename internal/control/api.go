package control

type CreatePortalRequest struct {
	DestAbs              string `json:"dest_abs"`
	OpenMinutes          int    `json:"open_minutes"`
	Reusable             bool   `json:"reusable"`
	DefaultPolicy        string `json:"default_policy"`
	AutorenameOnConflict bool   `json:"autorename_on_conflict"`
	// Mode is "upload" (default) or "host". When "host", HostRelpath names the
	// single file (relative to DestAbs) the portal serves for download.
	Mode        string `json:"mode"`
	HostRelpath string `json:"host_relpath"`
}

type CreatePortalResponse struct {
	PortalID  string `json:"portal_id"`
	ExpiresAt string `json:"expires_at"`
	Mode      string `json:"mode"`
}
