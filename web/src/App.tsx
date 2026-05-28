import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";

type StatusTone = "info" | "ok" | "error" | "warn";

type StatusState = {
  message: string;
  tone: StatusTone;
};

type UploadStatus =
  | "queued"
  | "initializing"
  | "uploading"
  | "done"
  | "failed"
  | "canceled";

type ItemPreview =
  | { type: "image"; url: string }
  | { type: "text"; snippet: string };

type QueueItem = {
  id: string;
  file: File;
  relpath: string;
  status: UploadStatus;
  progress: number;
  loaded: number;
  error?: string;
  preview?: ItemPreview;
};

type QueueCandidate = {
  file: File;
  relpath: string;
  preview?: ItemPreview;
};

type ClaimPolicy = {
  overwrite: boolean;
  autorename: boolean;
};

type ClaimResponse = {
  portal_id: string;
  client_token: string;
  expires_at: string;
  policy: ClaimPolicy;
  reusable: boolean;
};

type PortalInfoResponse = {
  portal_id: string;
  expires_at: string;
  policy: ClaimPolicy;
  reusable: boolean;
};

type HostedInfoResponse = {
  portal_id: string;
  filename: string;
  size: number;
  expires_at: string;
};

type Route =
  | { kind: "landing" }
  | { kind: "portal"; portalId: string }
  | { kind: "claimed"; portalId: string }
  | { kind: "download"; portalId: string };

type PreflightConflict = {
  relpath: string;
  reason: string;
};

type DropServeFileSystemEntry = {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
  fullPath: string;
  file: (success: (file: File) => void, error?: (err: DOMException) => void) => void;
  createReader: () => DropServeDirectoryReader;
};

type DropServeDirectoryReader = {
  readEntries: (
    success: (entries: DropServeFileSystemEntry[]) => void,
    error?: (err: DOMException) => void
  ) => void;
};

type DataTransferItemWithEntry = DataTransferItem & {
  webkitGetAsEntry?: () => DropServeFileSystemEntry | null;
};

// Files at or below this size are hashed client-side (SHA-256) so the server
// can reject in-transit corruption. Larger files skip the client hash to keep
// big uploads fast; the server still records its own checksum. Hashing also
// requires a secure context (https or localhost) for window.crypto.subtle.
const MAX_HASH_BYTES = 64 * 1024 * 1024;

const fileInputProps = {
  multiple: true
};

const folderInputProps = {
  multiple: true,
  webkitdirectory: "true",
  directory: "true"
} as React.InputHTMLAttributes<HTMLInputElement>;

const defaultStatus: StatusState = {
  message: "Preparing portal…",
  tone: "info"
};

function App() {
  const route = useMemo(() => getRoute(window.location.pathname), []);

  return (
    <div className={`app app-${route.kind}`}>
      {route.kind === "claimed" ? (
        <ClaimedPage portalId={route.portalId} />
      ) : route.kind === "portal" ? (
        <PortalPage portalId={route.portalId} />
      ) : route.kind === "download" ? (
        <DownloadPage portalId={route.portalId} />
      ) : (
        <LandingPage />
      )}
    </div>
  );
}

function LandingPage() {
  return (
    <section className="landing" aria-label="DropServe">
      <div className="landing-command" role="img" aria-label="dropserve command prompt">
        <span className="landing-prompt">&gt;</span>
        <span className="landing-text">dropserve</span>
        <span className="landing-caret" aria-hidden="true" />
      </div>
      <p className="landing-tagline">Drop a file on someone&apos;s LAN. No accounts, no cloud.</p>
      <ol className="landing-steps">
        <li>
          <span className="landing-step-num">1</span>
          Run <code>dropserve</code> in a folder to open an upload portal, or{" "}
          <code>dropserve host &lt;file&gt;</code> to share one file.
        </li>
        <li>
          <span className="landing-step-num">2</span>
          Copy the link the CLI prints.
        </li>
        <li>
          <span className="landing-step-num">3</span>
          Open it in any browser on your network.
        </li>
      </ol>
    </section>
  );
}

function ClaimedPage({ portalId }: { portalId: string }) {
  return (
    <section className="claimed-screen" aria-labelledby="claimed-title">
      <div className="claimed-content">
        <div className="claimed-meta">Portal {portalId}</div>
        <h1 id="claimed-title">In use</h1>
        <p className="claimed-subtitle">
          This portal was opened on another device. Ask the host to open a fresh link.
        </p>
        <div className="claimed-actions">
          <a className="claimed-button" href="/">Back to home</a>
        </div>
      </div>
    </section>
  );
}

function PortalPage({ portalId }: { portalId: string }) {
  const [status, setStatus] = useState<StatusState>(defaultStatus);
  const [claimed, setClaimed] = useState(false);
  const [running, setRunning] = useState(false);
  const [queue, setQueue] = useState<QueueItem[]>([]);
  const [conflicts, setConflicts] = useState<PreflightConflict[]>([]);
  const [defaultPolicy, setDefaultPolicy] = useState<"overwrite" | "autorename">(
    "overwrite"
  );
  const [speedBps, setSpeedBps] = useState(0);
  const [expiresAt, setExpiresAt] = useState<string | null>(null);
  const [portalReusable, setPortalReusable] = useState(false);
  const [fatalError, setFatalError] = useState<string | null>(null);
  const [portalClosed, setPortalClosed] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const [dragging, setDragging] = useState(false);

  const clientTokenRef = useRef("");
  const infoAttemptedRef = useRef(false);
  const queueRef = useRef<QueueItem[]>([]);
  const claimedRef = useRef(false);
  const runningRef = useRef(false);
  const policyRef = useRef<"overwrite" | "autorename">("overwrite");
  const activeXhrRef = useRef<{ id: string; xhr: XMLHttpRequest } | null>(null);
  const uploadedBytesRef = useRef(0);
  const speedTimerRef = useRef<number | null>(null);
  const lastSpeedBytesRef = useRef(0);
  const lastSpeedTimeRef = useRef(0);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    queueRef.current = queue;
  }, [queue]);
  useEffect(() => {
    claimedRef.current = claimed;
  }, [claimed]);
  useEffect(() => {
    runningRef.current = running;
  }, [running]);
  useEffect(() => {
    policyRef.current = defaultPolicy;
  }, [defaultPolicy]);

  const updateStatus = useCallback((message: string, tone: StatusTone = "info") => {
    setStatus({ message, tone });
  }, []);

  const updateQueueItem = useCallback(
    (id: string, updates: Partial<QueueItem>) => {
      setQueue((items) =>
        items.map((item) => (item.id === id ? { ...item, ...updates } : item))
      );
    },
    []
  );

  // Derived totals (recomputed from the queue so retry/remove stay consistent).
  const activeItems = queue.filter((item) => item.status !== "canceled");
  const totalBytes = activeItems.reduce((sum, item) => sum + item.file.size, 0);
  const uploadedBytes = activeItems.reduce((sum, item) => {
    if (item.status === "done") {
      return sum + item.file.size;
    }
    if (item.status === "uploading") {
      return sum + item.loaded;
    }
    return sum;
  }, 0);
  uploadedBytesRef.current = uploadedBytes;
  const overallProgress =
    totalBytes > 0 ? Math.min(100, Math.round((uploadedBytes / totalBytes) * 100)) : 0;
  const queuedCount = queue.filter((item) => item.status === "queued").length;
  const doneCount = queue.filter((item) => item.status === "done").length;
  const failedCount = queue.filter((item) => item.status === "failed").length;
  const conflictVerb = defaultPolicy === "autorename" ? "auto-renamed" : "overwritten";
  const expiryLabel = expiresAt ? formatTimestamp(expiresAt) : "";
  const allSettled =
    !running &&
    activeItems.length > 0 &&
    activeItems.every((item) => item.status === "done" || item.status === "failed");
  const showSuccess = allSettled && failedCount === 0;

  const startSpeedTimer = useCallback(() => {
    if (speedTimerRef.current !== null) {
      return;
    }
    lastSpeedBytesRef.current = uploadedBytesRef.current;
    lastSpeedTimeRef.current = performance.now();
    speedTimerRef.current = window.setInterval(() => {
      const now = performance.now();
      const deltaBytes = uploadedBytesRef.current - lastSpeedBytesRef.current;
      const deltaSeconds = (now - lastSpeedTimeRef.current) / 1000;
      if (deltaSeconds > 0) {
        setSpeedBps(Math.max(0, deltaBytes / deltaSeconds));
      }
      lastSpeedBytesRef.current = uploadedBytesRef.current;
      lastSpeedTimeRef.current = now;
    }, 600);
  }, []);

  const stopSpeedTimer = useCallback(() => {
    if (speedTimerRef.current === null) {
      return;
    }
    window.clearInterval(speedTimerRef.current);
    speedTimerRef.current = null;
    setSpeedBps(0);
  }, []);

  const runPreflight = useCallback(
    async (items: QueueItem[], showError = false) => {
      const pending = items.filter((item) => item.status === "queued");
      if (!claimedRef.current || runningRef.current || pending.length === 0) {
        setConflicts([]);
        return true;
      }
      const payload = {
        items: pending.map((item) => ({
          relpath: item.relpath,
          size: item.file.size
        }))
      };
      try {
        const response = await fetch(`/api/portals/${portalId}/preflight`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "X-Client-Token": clientTokenRef.current
          },
          body: JSON.stringify(payload)
        });
        if (!response.ok) {
          if (showError) {
            const message = await readError(response);
            updateStatus(`Preflight failed: ${message}`, "error");
          }
          return false;
        }
        const data = await response.json();
        setConflicts(Array.isArray(data.conflicts) ? data.conflicts : []);
        return true;
      } catch {
        if (showError) {
          updateStatus("Preflight failed.", "error");
        }
        return false;
      }
    },
    [portalId, updateStatus]
  );

  const addQueueItems = useCallback(
    (items: QueueCandidate[]) => {
      if (!claimedRef.current) {
        return;
      }
      const normalized = items.filter((item) => item.file);
      if (normalized.length === 0) {
        return;
      }
      setQueue((existing) => {
        const taken = new Set(existing.map((item) => item.relpath));
        const next = [...existing];
        for (const item of normalized) {
          const base = item.relpath || item.file.webkitRelativePath || item.file.name;
          const relpath = uniqueName(base, taken);
          taken.add(relpath);
          next.push({
            id: makeLocalID(),
            file: item.file,
            relpath,
            status: "queued",
            progress: 0,
            loaded: 0,
            preview: item.preview
          });
        }
        runPreflight(next, false);
        return next;
      });
    },
    [runPreflight]
  );

  const claimPortal = useCallback(async () => {
    if (!portalId) {
      setFatalError("This portal link is invalid.");
      return;
    }
    updateStatus("Claiming portal…", "info");
    try {
      const response = await fetch(`/api/portals/${portalId}/claim`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}"
      });
      if (!response.ok) {
        if (response.status === 409) {
          redirectToClaimedPortal(portalId);
          return;
        }
        const message = await readError(response);
        setFatalError(message);
        return;
      }
      const data: ClaimResponse = await response.json();
      clientTokenRef.current = data.client_token;
      setExpiresAt(data.expires_at || null);
      const policy = data.policy && data.policy.autorename ? "autorename" : "overwrite";
      setDefaultPolicy(policy);
      setPortalReusable(Boolean(data.reusable));
      setClaimed(true);
      claimedRef.current = true;
      updateStatus("Portal ready. Drop, choose, or paste files to upload.", "ok");
    } catch {
      setFatalError("Couldn't reach the portal. Check your connection and reload.");
    }
  }, [portalId, updateStatus]);

  const loadPortalInfo = useCallback(async () => {
    if (!portalId) {
      setFatalError("This portal link is invalid.");
      return;
    }
    updateStatus("Loading portal…", "info");
    try {
      const response = await fetch(`/api/portals/${portalId}/info`);
      if (!response.ok) {
        const message = await readError(response);
        setFatalError(message);
        return;
      }
      const data: PortalInfoResponse = await response.json();
      setExpiresAt(data.expires_at || null);
      const policy = data.policy && data.policy.autorename ? "autorename" : "overwrite";
      setDefaultPolicy(policy);
      const reusable = Boolean(data.reusable);
      setPortalReusable(reusable);
      if (reusable) {
        setClaimed(true);
        claimedRef.current = true;
        updateStatus("Reusable portal ready. Drop, choose, or paste files.", "ok");
        return;
      }
      await claimPortal();
    } catch {
      setFatalError("Couldn't reach the portal. Check your connection and reload.");
    }
  }, [claimPortal, portalId, updateStatus]);

  const initUpload = useCallback(
    async (item: QueueItem, clientSHA256: string | null) => {
      const payload = {
        upload_id: makeUploadID(),
        relpath: item.relpath,
        size: item.file.size,
        client_sha256: clientSHA256,
        policy: policyRef.current
      };
      const response = await fetch(`/api/portals/${portalId}/uploads`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Client-Token": clientTokenRef.current
        },
        body: JSON.stringify(payload)
      });
      if (!response.ok) {
        const message = await readError(response);
        throw new Error(message);
      }
      return response.json();
    },
    [portalId]
  );

  const putUpload = useCallback(
    (item: QueueItem, putUrl: string) =>
      new Promise<void>((resolve, reject) => {
        const request = new XMLHttpRequest();
        activeXhrRef.current = { id: item.id, xhr: request };
        request.open("PUT", putUrl);
        request.setRequestHeader("X-Client-Token", clientTokenRef.current);
        request.upload.onprogress = (event) => {
          if (!event.lengthComputable) {
            return;
          }
          const percent =
            item.file.size > 0 ? Math.round((event.loaded / item.file.size) * 100) : 100;
          updateQueueItem(item.id, {
            status: "uploading",
            progress: percent,
            loaded: event.loaded
          });
        };
        request.onload = () => {
          activeXhrRef.current = null;
          if (request.status >= 200 && request.status < 300) {
            resolve();
            return;
          }
          let message = request.statusText || "upload failed";
          try {
            const data = JSON.parse(request.responseText);
            if (data && data.error) {
              message = data.error;
            }
          } catch {
            // keep statusText
          }
          reject(new Error(message));
        };
        request.onerror = () => {
          activeXhrRef.current = null;
          reject(new Error("network error"));
        };
        request.onabort = () => {
          activeXhrRef.current = null;
          reject(new CanceledError());
        };
        request.send(item.file);
      }),
    [updateQueueItem]
  );

  const runQueue = useCallback(async () => {
    if (runningRef.current || !claimedRef.current) {
      return;
    }
    if (!queueRef.current.some((item) => item.status === "queued")) {
      return;
    }
    const preflightOk = await runPreflight(queueRef.current, true);
    if (!preflightOk) {
      return;
    }
    setRunning(true);
    runningRef.current = true;
    setSpeedBps(0);
    startSpeedTimer();

    // Re-read the queue each pass so newly added items are picked up and
    // removed/canceled items are skipped. A single failure no longer halts
    // the rest of the queue. `processed` guards against acting twice on the
    // same item before React flushes its status change; retries start a fresh
    // run (with a fresh set) once this one finishes.
    const processed = new Set<string>();
    while (true) {
      const item = queueRef.current.find(
        (entry) => entry.status === "queued" && !processed.has(entry.id)
      );
      if (!item) {
        break;
      }
      processed.add(item.id);

      updateQueueItem(item.id, { status: "initializing", progress: 0, loaded: 0, error: undefined });

      let initResponse;
      try {
        const sha = await computeSha256(item.file);
        initResponse = await initUpload(item, sha);
      } catch (error) {
        updateQueueItem(item.id, {
          status: "failed",
          error: error instanceof Error ? error.message : "upload failed"
        });
        continue;
      }

      // Honor a cancel (or removal) that landed while we were hashing or
      // initializing, before the expensive PUT begins.
      const latest = queueRef.current.find((entry) => entry.id === item.id);
      if (!latest || latest.status === "canceled") {
        continue;
      }

      updateQueueItem(item.id, { status: "uploading", progress: 0, loaded: 0 });
      try {
        await putUpload(item, initResponse.put_url);
        updateQueueItem(item.id, { status: "done", progress: 100, loaded: item.file.size });
      } catch (error) {
        if (error instanceof CanceledError) {
          updateQueueItem(item.id, { status: "canceled", progress: 0, loaded: 0 });
          continue;
        }
        updateQueueItem(item.id, {
          status: "failed",
          error: error instanceof Error ? error.message : "upload failed"
        });
        continue;
      }
    }

    setRunning(false);
    runningRef.current = false;
    stopSpeedTimer();
    // The completion banner is driven by a state-derived effect below so its
    // counts always reflect the flushed queue, not the lagging ref.
  }, [
    initUpload,
    putUpload,
    runPreflight,
    startSpeedTimer,
    stopSpeedTimer,
    updateQueueItem
  ]);

  useEffect(() => {
    if (!portalId || infoAttemptedRef.current) {
      return;
    }
    infoAttemptedRef.current = true;
    loadPortalInfo();
  }, [loadPortalInfo, portalId]);

  useEffect(() => () => stopSpeedTimer(), [stopSpeedTimer]);

  // Revoke object URLs for image previews on unmount.
  useEffect(
    () => () => {
      queueRef.current.forEach((item) => {
        if (item.preview?.type === "image") {
          URL.revokeObjectURL(item.preview.url);
        }
      });
    },
    []
  );

  const handleFileInput = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      addQueueItems(normalizeFileList(event.target.files));
      event.target.value = "";
    },
    [addQueueItems]
  );

  const handleDrop = useCallback(
    async (event: React.DragEvent<HTMLDivElement>) => {
      setDragging(false);
      if (!claimedRef.current) {
        return;
      }
      event.preventDefault();
      addQueueItems(await collectDropItems(event.dataTransfer));
    },
    [addQueueItems]
  );

  const handleDragOver = useCallback((event: React.DragEvent<HTMLDivElement>) => {
    if (!claimedRef.current) {
      return;
    }
    event.preventDefault();
    setDragging(true);
  }, []);

  const handleDragLeave = useCallback(() => setDragging(false), []);

  // Clipboard paste: images (AUR-29) and text (AUR-30). Document-level, scoped
  // to the portal page, gated on the portal being claimed.
  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      if (!claimedRef.current || !event.clipboardData) {
        return;
      }
      const candidates = candidatesFromClipboard(event.clipboardData);
      if (candidates.kind === "items") {
        event.preventDefault();
        addQueueItems(candidates.items);
        const label =
          candidates.items.length === 1
            ? candidates.items[0].relpath
            : `${candidates.items.length} items`;
        updateStatus(`Pasted ${label}.`, "ok");
      } else if (candidates.kind === "empty") {
        updateStatus("Clipboard has nothing to paste.", "warn");
      }
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [addQueueItems, updateStatus]);

  const handlePasteTextButton = useCallback(async () => {
    if (!claimedRef.current) {
      return;
    }
    const clip = navigator.clipboard;
    if (!clip || typeof clip.readText !== "function") {
      updateStatus("Press ⌘/Ctrl+V to paste text.", "info");
      return;
    }
    try {
      const text = await clip.readText();
      if (!text || text.trim() === "") {
        updateStatus("Clipboard has no text.", "warn");
        return;
      }
      addQueueItems([textCandidate(text)]);
      updateStatus("Pasted text.", "ok");
    } catch {
      updateStatus("Press ⌘/Ctrl+V to paste text.", "info");
    }
  }, [addQueueItems, updateStatus]);

  const handleChooseFiles = useCallback(() => {
    if (claimedRef.current) {
      fileInputRef.current?.click();
    }
  }, []);

  const handleChooseFolders = useCallback(() => {
    if (claimedRef.current) {
      folderInputRef.current?.click();
    }
  }, []);

  const retryItem = useCallback(
    (id: string) => {
      updateQueueItem(id, { status: "queued", progress: 0, loaded: 0, error: undefined });
    },
    [updateQueueItem]
  );

  const removeItem = useCallback(
    (id: string) => {
      const item = queueRef.current.find((entry) => entry.id === id);
      if (!item) {
        return;
      }
      // Decide off the live XHR ref, not the displayed status, which lags React
      // renders. If this row owns the in-flight PUT, abort it — this also covers
      // the window where putUpload has started but the "uploading" status hasn't
      // rendered yet (so the row may still read "initializing"). onabort marks it
      // canceled.
      if (activeXhrRef.current?.id === id) {
        activeXhrRef.current.xhr.abort();
        return;
      }
      if (item.status === "initializing") {
        // No XHR in flight yet (still hashing / sending the init request) and not
        // the active transfer. Mark it canceled so the queue loop skips the PUT.
        // Update queueRef synchronously since the effect-based sync lags a render
        // and init may resolve before then.
        queueRef.current = queueRef.current.map((entry) =>
          entry.id === id ? { ...entry, status: "canceled", progress: 0, loaded: 0 } : entry
        );
        updateQueueItem(id, { status: "canceled", progress: 0, loaded: 0 });
        return;
      }
      if (item.status === "uploading") {
        // Shown as uploading but doesn't own the active XHR: its transfer already
        // finished and the status just hasn't flushed — leave it alone.
        return;
      }
      if (item.preview?.type === "image") {
        URL.revokeObjectURL(item.preview.url);
      }
      setQueue((items) => items.filter((entry) => entry.id !== id));
    },
    [updateQueueItem]
  );

  const handleCopyLink = useCallback(async () => {
    const ok = await copyText(window.location.href);
    updateStatus(ok ? "Link copied to clipboard." : "Copy failed — copy the URL from the address bar.", ok ? "ok" : "warn");
    if (ok) {
      setLinkCopied(true);
      window.setTimeout(() => setLinkCopied(false), 2000);
    }
  }, [updateStatus]);

  const closePortal = useCallback(async () => {
    try {
      const response = await fetch(`/api/portals/${portalId}/close`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-Client-Token": clientTokenRef.current
        },
        body: "{}"
      });
      if (!response.ok && response.status !== 410) {
        const message = await readError(response);
        updateStatus(`Couldn't close portal: ${message}`, "error");
        return;
      }
      setPortalClosed(true);
    } catch {
      updateStatus("Couldn't reach the server to close the portal.", "error");
    }
  }, [portalId, updateStatus]);

  // Auto-start the queue whenever there is pending work.
  useEffect(() => {
    if (claimed && !running && queuedCount > 0 && !portalClosed) {
      runQueue();
    }
  }, [claimed, portalClosed, queuedCount, runQueue, running]);

  // Completion banner, derived from live state so the counts are always
  // accurate (the queue ref can lag the final status update by one tick).
  useEffect(() => {
    if (running || !allSettled) {
      return;
    }
    if (failedCount > 0) {
      updateStatus(
        `${failedCount} ${failedCount === 1 ? "file" : "files"} failed. Retry below.`,
        "error"
      );
    } else if (doneCount > 0) {
      updateStatus("All uploads complete.", "ok");
    }
  }, [allSettled, doneCount, failedCount, running, updateStatus]);

  if (fatalError) {
    return (
      <TerminalCard
        eyebrow={`Portal ${portalId}`}
        title="Portal unavailable"
        message={fatalError}
        action={{ href: "/", label: "Back to home" }}
      />
    );
  }

  if (portalClosed) {
    return (
      <TerminalCard
        eyebrow={`Portal ${portalId}`}
        title="Portal closed"
        message={
          doneCount > 0
            ? `Done. ${doneCount} ${doneCount === 1 ? "file" : "files"} delivered. This link is no longer active.`
            : "This portal is closed. The link is no longer active."
        }
        tone="ok"
        action={{ href: "/", label: "Back to home" }}
      />
    );
  }

  return (
    <main className="portal">
      <header className="portal-bar">
        <div className="portal-bar-meta">
          <span className="portal-id">Portal {portalId}</span>
          {portalReusable && <span className="badge">Reusable</span>}
          {expiryLabel && <span className="portal-expiry">Expires {expiryLabel}</span>}
        </div>
        <button
          type="button"
          className="link-button"
          onClick={handleCopyLink}
          title="Copy this portal link"
        >
          <CopyIcon />
          {linkCopied ? "Copied" : "Copy link"}
        </button>
      </header>

      <div className={`status-banner status-${status.tone}`} role="status">
        {status.message}
      </div>

      <section
        className={`dropzone${dragging ? " dragging" : ""}${claimed ? "" : " disabled"}`}
        onDrop={handleDrop}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        aria-label="Upload dropzone"
      >
        <div className="dropzone-art" aria-hidden="true">
          <UploadGlyph />
        </div>
        <h1 className="dropzone-title">Drag files or folders here</h1>
        <p className="dropzone-hint">or use the buttons below — you can also paste an image or text</p>
        <div className="dropzone-actions">
          <button type="button" className="action" onClick={handleChooseFiles} disabled={!claimed}>
            <FileIcon /> Choose files
          </button>
          <button type="button" className="action" onClick={handleChooseFolders} disabled={!claimed}>
            <FolderIcon /> Choose folders
          </button>
          <button type="button" className="action" onClick={handlePasteTextButton} disabled={!claimed}>
            <TextIcon /> Paste text
          </button>
        </div>
        <input
          {...fileInputProps}
          ref={fileInputRef}
          type="file"
          className="visually-hidden-input"
          disabled={!claimed}
          onChange={handleFileInput}
        />
        <input
          {...folderInputProps}
          ref={folderInputRef}
          type="file"
          className="visually-hidden-input"
          disabled={!claimed}
          onChange={handleFileInput}
        />
      </section>

      {showSuccess && (
        <section className="success-card" aria-live="polite">
          <div className="success-check" aria-hidden="true">
            <CheckIcon />
          </div>
          <div className="success-copy">
            <div className="success-title">
              {doneCount} {doneCount === 1 ? "file" : "files"} uploaded
            </div>
            <div className="success-sub">Portal stays open until it expires, or close it now.</div>
          </div>
          <div className="success-actions">
            <button type="button" className="action" onClick={handleChooseFiles}>
              Upload more
            </button>
            <button type="button" className="action action-primary" onClick={closePortal}>
              Close portal now
            </button>
          </div>
        </section>
      )}

      {activeItems.length > 0 && (
        <section className="progress-panel">
          <div className="progress-header">
            <span className="progress-title">Overall progress</span>
            <span className="progress-value">{overallProgress}%</span>
          </div>
          <div className="progress-track">
            <div className="progress-bar" style={{ width: `${overallProgress}%` }} />
          </div>
          <div className="progress-meta">
            <span>{formatBytes(uploadedBytes)} / {formatBytes(totalBytes)}</span>
            <span>{doneCount}/{activeItems.length} done{failedCount > 0 ? ` · ${failedCount} failed` : ""}</span>
            <span>{running ? `${formatBytes(speedBps)}/s` : "—"}</span>
          </div>
        </section>
      )}

      {conflicts.length > 0 && (
        <section className="conflict-panel">
          <div className="conflict-title">Filename conflicts detected</div>
          <div className="conflict-message">
            {conflicts.length} {conflicts.length === 1 ? "file" : "files"} already exist and will be {conflictVerb}.
          </div>
          <label className="toggle">
            <input
              type="checkbox"
              checked={defaultPolicy === "autorename"}
              disabled={running}
              onChange={(event) =>
                setDefaultPolicy(event.target.checked ? "autorename" : "overwrite")
              }
            />
            Auto-rename conflicts instead of overwriting
          </label>
        </section>
      )}

      {queue.length > 0 && (
        <section className="queue-card">
          <div className="queue-header">
            <h2>Queue</h2>
            <span className="queue-meta">{queue.length} {queue.length === 1 ? "item" : "items"}</span>
          </div>
          <ul className="queue-list">
            {queue.map((item) => (
              <QueueRow key={item.id} item={item} onRetry={retryItem} onRemove={removeItem} />
            ))}
          </ul>
        </section>
      )}
    </main>
  );
}

function QueueRow({
  item,
  onRetry,
  onRemove
}: {
  item: QueueItem;
  onRetry: (id: string) => void;
  onRemove: (id: string) => void;
}) {
  const progress = Math.min(100, Math.max(0, item.progress));
  const statusLabel = queueStatusLabel(item.status);
  const preview = item.preview;
  const canRemove =
    item.status === "queued" ||
    item.status === "uploading" ||
    item.status === "initializing" ||
    item.status === "failed" ||
    item.status === "canceled";
  const removeLabel =
    item.status === "uploading" || item.status === "initializing" ? "Cancel" : "Remove";

  return (
    <li className={`queue-row status-${item.status}`}>
      <div className="queue-thumb" aria-hidden="true">
        {preview && preview.type === "image" ? (
          <img src={preview.url} alt="" />
        ) : preview && preview.type === "text" ? (
          <span className="queue-thumb-text">{preview.snippet}</span>
        ) : (
          <FileIcon />
        )}
      </div>
      <div className="queue-main">
        <div className="queue-name" title={item.relpath}>
          {item.relpath}
        </div>
        <div className="queue-progress">
          <div className="queue-bar" style={{ width: `${progress}%` }} />
        </div>
        {item.status === "failed" && item.error && (
          <div className="queue-error">{item.error}</div>
        )}
      </div>
      <div className="queue-side">
        <span className="queue-status-label">{statusLabel}</span>
        <div className="queue-row-actions">
          {item.status === "failed" && (
            <button type="button" className="row-action" onClick={() => onRetry(item.id)}>
              Retry
            </button>
          )}
          {canRemove && (
            <button
              type="button"
              className="row-action row-action-quiet"
              onClick={() => onRemove(item.id)}
            >
              {removeLabel}
            </button>
          )}
          {item.status === "done" && <span className="queue-percent">100%</span>}
          {item.status === "uploading" && <span className="queue-percent">{progress}%</span>}
        </div>
      </div>
    </li>
  );
}

function DownloadPage({ portalId }: { portalId: string }) {
  const [info, setInfo] = useState<HostedInfoResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linkCopied, setLinkCopied] = useState(false);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const response = await fetch(`/api/portals/${portalId}/hosted`);
        if (!response.ok) {
          const message =
            response.status === 410
              ? "This download link has expired."
              : response.status === 404
                ? "This download link is invalid or no longer available."
                : await readError(response);
          if (active) {
            setError(message);
          }
          return;
        }
        const data: HostedInfoResponse = await response.json();
        if (active) {
          setInfo(data);
        }
      } catch {
        if (active) {
          setError("Couldn't reach the server. Check your connection and reload.");
        }
      }
    })();
    return () => {
      active = false;
    };
  }, [portalId]);

  const handleCopyLink = useCallback(async () => {
    const ok = await copyText(window.location.href);
    if (ok) {
      setLinkCopied(true);
      window.setTimeout(() => setLinkCopied(false), 2000);
    }
  }, []);

  if (error) {
    return (
      <TerminalCard
        eyebrow="Download"
        title="Not available"
        message={error}
        action={{ href: "/", label: "Back to home" }}
      />
    );
  }

  return (
    <main className="download-card">
      <div className="download-eyebrow">Shared file</div>
      <div className="download-icon" aria-hidden="true">
        <FileIcon />
      </div>
      <h1 className="download-name" title={info?.filename ?? ""}>
        {info ? info.filename : "Loading…"}
      </h1>
      <div className="download-size">{info ? formatBytes(info.size) : " "}</div>
      {info && info.expires_at && (
        <div className="download-expiry">Available until {formatTimestamp(info.expires_at)}</div>
      )}
      <a
        className={`download-button${info ? "" : " disabled"}`}
        href={info ? `/api/portals/${portalId}/download` : undefined}
        aria-disabled={!info}
        download
      >
        <DownloadIcon />
        Download
      </a>
      <button type="button" className="link-button download-copy" onClick={handleCopyLink}>
        <CopyIcon />
        {linkCopied ? "Copied" : "Copy link"}
      </button>
    </main>
  );
}

function TerminalCard({
  eyebrow,
  title,
  message,
  action,
  tone = "info"
}: {
  eyebrow: string;
  title: string;
  message: string;
  action: { href: string; label: string };
  tone?: StatusTone;
}) {
  return (
    <section className={`terminal-card tone-${tone}`}>
      <div className="terminal-eyebrow">{eyebrow}</div>
      <h1 className="terminal-title">{title}</h1>
      <p className="terminal-message">{message}</p>
      <a className="action action-primary" href={action.href}>
        {action.label}
      </a>
    </section>
  );
}

// --- icons -----------------------------------------------------------------

function CopyIcon() {
  return (
    <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden="true" focusable="false">
      <rect x="6.5" y="6.5" width="9" height="9" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M13 6.5V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v6a2 2 0 0 0 2 2h1.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function FileIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
      <path d="M6 2.5h5l4 4v11H6z" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M11 2.5v4h4" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function FolderIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
      <path d="M2.5 6.5h6l1.6 2h7.4v8.5H2.5z" fill="none" stroke="currentColor" strokeWidth="1.5" />
      <path d="M2.5 6.5v-2h5l1.6 2" fill="none" stroke="currentColor" strokeWidth="1.5" />
    </svg>
  );
}

function TextIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
      <path d="M4 5h12M4 9h12M4 13h8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

function DownloadIcon() {
  return (
    <svg viewBox="0 0 20 20" width="18" height="18" aria-hidden="true" focusable="false">
      <path d="M10 3v9m0 0 3.5-3.5M10 12 6.5 8.5M4 15.5h12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function CheckIcon() {
  return (
    <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true" focusable="false">
      <path d="M5 12.5 10 17l9-10" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function UploadGlyph() {
  return (
    <svg viewBox="0 0 48 48" width="46" height="46" aria-hidden="true" focusable="false">
      <path d="M24 30V12m0 0 7 7m-7-7-7 7" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M10 30v6a2 2 0 0 0 2 2h24a2 2 0 0 0 2-2v-6" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" />
    </svg>
  );
}

// --- helpers ---------------------------------------------------------------

class CanceledError extends Error {
  constructor() {
    super("canceled");
    this.name = "CanceledError";
  }
}

function getRoute(pathname: string): Route {
  const portalMatch = pathname.match(/^\/p\/([^/]+)(?:\/([^/]+))?\/?$/);
  if (portalMatch) {
    const subpage = portalMatch[2] || "";
    if (subpage === "claimed") {
      return { kind: "claimed", portalId: portalMatch[1] };
    }
    if (subpage === "") {
      return { kind: "portal", portalId: portalMatch[1] };
    }
  }
  const downloadMatch = pathname.match(/^\/d\/([^/]+)\/?$/);
  if (downloadMatch) {
    return { kind: "download", portalId: downloadMatch[1] };
  }
  return { kind: "landing" };
}

function queueStatusLabel(status: UploadStatus): string {
  switch (status) {
    case "queued":
      return "Queued";
    case "initializing":
      return "Starting";
    case "uploading":
      return "Uploading";
    case "done":
      return "Done";
    case "failed":
      return "Failed";
    case "canceled":
      return "Canceled";
    default:
      return status;
  }
}

function redirectToClaimedPortal(portalId: string) {
  if (!portalId) {
    return;
  }
  window.location.assign(`/p/${encodeURIComponent(portalId)}/claimed`);
}

function makeLocalID() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `q_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
}

function makeUploadID() {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) {
    return crypto.randomUUID();
  }
  return `u_${Math.random().toString(16).slice(2)}${Date.now().toString(16)}`;
}

// computeSha256 hashes small files so the server can detect in-transit
// corruption. Returns null when the file is too large or when a secure context
// (https/localhost) is unavailable, in which case the server records its own
// checksum and integrity is verified out of band.
async function computeSha256(file: File): Promise<string | null> {
  if (file.size > MAX_HASH_BYTES) {
    return null;
  }
  if (typeof crypto === "undefined" || !crypto.subtle) {
    return null;
  }
  try {
    const buffer = await file.arrayBuffer();
    const digest = await crypto.subtle.digest("SHA-256", buffer);
    return Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");
  } catch {
    return null;
  }
}

async function copyText(value: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {
      // fall through to legacy path
    }
  }
  try {
    const textarea = document.createElement("textarea");
    textarea.value = value;
    textarea.style.position = "fixed";
    textarea.style.opacity = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(textarea);
    return ok;
  } catch {
    return false;
  }
}

function uniqueName(name: string, taken: Set<string>): string {
  if (!taken.has(name)) {
    return name;
  }
  // Only uniquify the file name, keeping any directory prefix intact. Splitting
  // on the whole path's last dot would mangle paths like "dir.v1/README" or
  // "dir/.env".
  const slash = name.lastIndexOf("/");
  const dir = slash >= 0 ? name.slice(0, slash + 1) : "";
  const base = slash >= 0 ? name.slice(slash + 1) : name;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  let i = 2;
  while (taken.has(`${dir}${stem}-${i}${ext}`)) {
    i += 1;
  }
  return `${dir}${stem}-${i}${ext}`;
}

function pastedStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}_${pad(
    date.getHours()
  )}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function extForImageType(type: string): string {
  const map: Record<string, string> = {
    "image/png": "png",
    "image/jpeg": "jpg",
    "image/gif": "gif",
    "image/webp": "webp",
    "image/bmp": "bmp",
    "image/svg+xml": "svg"
  };
  return map[type] || "png";
}

function textCandidate(text: string): QueueCandidate {
  const file = new File([text], `pasted-${pastedStamp(new Date())}.txt`, {
    type: "text/plain"
  });
  return {
    file,
    relpath: file.name,
    preview: { type: "text", snippet: text.slice(0, 120) }
  };
}

type ClipboardResult =
  | { kind: "items"; items: QueueCandidate[] }
  | { kind: "empty" }
  | { kind: "none" };

// candidatesFromClipboard prefers images (AUR-29); if none, falls back to plain
// text (AUR-30). Returns "empty" when the clipboard has no usable content and
// "none" when another handler should be left alone.
function candidatesFromClipboard(data: DataTransfer): ClipboardResult {
  const images: QueueCandidate[] = [];
  for (const item of Array.from(data.items || [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const blob = item.getAsFile();
      if (blob) {
        const ext = extForImageType(blob.type);
        const file = new File([blob], `pasted-${pastedStamp(new Date())}.${ext}`, {
          type: blob.type
        });
        images.push({
          file,
          relpath: file.name,
          preview: { type: "image", url: URL.createObjectURL(file) }
        });
      }
    }
  }
  if (images.length > 0) {
    return { kind: "items", items: images };
  }

  // Non-image files copied from the OS also arrive as file items.
  const files: QueueCandidate[] = [];
  for (const item of Array.from(data.items || [])) {
    if (item.kind === "file" && !item.type.startsWith("image/")) {
      const blob = item.getAsFile();
      if (blob && blob.name) {
        files.push({ file: blob, relpath: blob.name });
      }
    }
  }
  if (files.length > 0) {
    return { kind: "items", items: files };
  }

  const text = data.getData("text/plain");
  if (text && text.trim() !== "") {
    return { kind: "items", items: [textCandidate(text)] };
  }
  return { kind: "empty" };
}

function normalizeFileList(files: FileList | null): QueueCandidate[] {
  if (!files) {
    return [];
  }
  return Array.from(files).map((file) => ({
    file,
    relpath: file.webkitRelativePath || file.name
  }));
}

async function collectDropItems(dataTransfer: DataTransfer | null): Promise<QueueCandidate[]> {
  if (!dataTransfer) {
    return [];
  }
  const items = Array.from(dataTransfer.items || []);
  if (items.length === 0) {
    return normalizeFileList(dataTransfer.files);
  }
  const files: QueueCandidate[] = [];
  for (const item of items) {
    if (item.kind !== "file") {
      continue;
    }
    const entry = (item as DataTransferItemWithEntry).webkitGetAsEntry?.() as
      | DropServeFileSystemEntry
      | null;
    if (entry) {
      files.push(...(await readEntryFiles(entry)));
      continue;
    }
    const file = item.getAsFile?.();
    if (file) {
      files.push({ file, relpath: file.webkitRelativePath || file.name });
    }
  }
  return files;
}

async function readEntryFiles(entry: DropServeFileSystemEntry): Promise<QueueCandidate[]> {
  if (entry.isFile) {
    return new Promise((resolve) => {
      entry.file(
        (file) => {
          const relpath = stripLeadingSlash(entry.fullPath) || file.webkitRelativePath || file.name;
          resolve([{ file, relpath }]);
        },
        () => resolve([])
      );
    });
  }
  if (entry.isDirectory) {
    const reader = entry.createReader();
    const entries = await readDirectoryEntries(reader);
    const files: QueueCandidate[] = [];
    for (const child of entries) {
      files.push(...(await readEntryFiles(child)));
    }
    return files;
  }
  return [];
}

function readDirectoryEntries(reader: DropServeDirectoryReader): Promise<DropServeFileSystemEntry[]> {
  return new Promise((resolve) => {
    const entries: DropServeFileSystemEntry[] = [];
    const readBatch = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(entries);
            return;
          }
          entries.push(...batch);
          readBatch();
        },
        () => resolve(entries)
      );
    };
    readBatch();
  });
}

function stripLeadingSlash(value: string) {
  return value.replace(/^\/+/, "");
}

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "0 B";
  }
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const digits = value >= 10 || unitIndex === 0 ? 0 : 1;
  return `${value.toFixed(digits)} ${units[unitIndex]}`;
}

function formatTimestamp(value: string) {
  const date = new Date(value);
  if (Number.isNaN(date.valueOf())) {
    return value;
  }
  return date.toLocaleString();
}

async function readError(response: Response) {
  try {
    const data = await response.json();
    if (data && data.error) {
      return data.error as string;
    }
  } catch {
    // ignore
  }
  return response.statusText || "request failed";
}

export default App;
