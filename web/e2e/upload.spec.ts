import { test, expect, type APIRequestContext } from "@playwright/test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CONTROL_PORT } from "./ports";

// AUR-32 regression suite. Drives the real built binary through Chrome and
// verifies on-disk results for the upload behaviours that have regressed before:
// multi-file, nested folders, repeat uploads (overwrite + autorename), reusable
// vs one-time portals.

type PortalOpts = { dest: string; reusable?: boolean; policy?: "overwrite" | "autorename" };

// The control plane is bound to loopback on the public port + 1 (see
// config.ControlAddr / e2e/ports.ts), so portals are minted there rather than on
// the public listener — which no longer serves /api/control/*. Tests run on the
// same host.
const CONTROL_BASE = `http://127.0.0.1:${CONTROL_PORT}`;

async function createPortal(request: APIRequestContext, opts: PortalOpts): Promise<string> {
  const res = await request.post(`${CONTROL_BASE}/api/control/portals`, {
    data: {
      dest_abs: opts.dest,
      open_minutes: 60,
      reusable: opts.reusable ?? false,
      default_policy: opts.policy ?? "overwrite"
    }
  });
  expect(res.ok(), `create portal: ${res.status()}`).toBeTruthy();
  const data = (await res.json()) as { portal_id: string };
  return data.portal_id;
}

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFile(dir: string, rel: string, content: string): string {
  const full = path.join(dir, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  return full;
}

// listFiles returns committed files relative to dir, ignoring the server's
// .dropserve_tmp staging directory.
function listFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string, rel: string) => {
    for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
      if (entry.name.startsWith(".dropserve")) continue;
      const r = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(path.join(d, entry.name), r);
      else out.push(r);
    }
  };
  walk(dir, "");
  return out.sort();
}

async function openPortal(page: import("@playwright/test").Page, portalId: string) {
  await page.goto(`/p/${portalId}`);
  // Auto-claim enables the upload controls; wait for that before driving inputs.
  await expect(page.getByRole("button", { name: /Choose files/ })).toBeEnabled({ timeout: 15_000 });
}

const filesInput = (page: import("@playwright/test").Page) => page.locator('input[type="file"]').first();
const folderInput = (page: import("@playwright/test").Page) => page.locator('input[type="file"]').nth(1);

async function waitForUploaded(page: import("@playwright/test").Page, count: number) {
  await expect(page.locator(".success-title")).toContainText(`${count}`, { timeout: 20_000 });
}

test("multi-file upload lands every file with intact content", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  const src = tmpDir("ds-src-");
  const a = writeFile(src, "alpha.txt", "alpha-contents");
  const b = writeFile(src, "beta.bin", "beta-bytes-0123456789");
  const c = writeFile(src, "gamma.md", "# gamma");

  const portalId = await createPortal(request, { dest, reusable: true });
  await openPortal(page, portalId);
  await filesInput(page).setInputFiles([a, b, c]);

  await waitForUploaded(page, 3);
  await expect.poll(() => listFiles(dest)).toEqual(["alpha.txt", "beta.bin", "gamma.md"]);
  expect(fs.readFileSync(path.join(dest, "alpha.txt"), "utf8")).toBe("alpha-contents");
  expect(fs.readFileSync(path.join(dest, "beta.bin"), "utf8")).toBe("beta-bytes-0123456789");
  expect(fs.readFileSync(path.join(dest, "gamma.md"), "utf8")).toBe("# gamma");
});

test("folder upload preserves nested relative paths", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  const src = tmpDir("ds-src-");
  writeFile(src, "project/readme.txt", "root file");
  writeFile(src, "project/sub/deep.txt", "nested file");
  writeFile(src, "project/sub/again/leaf.txt", "leaf file");

  const portalId = await createPortal(request, { dest, reusable: true });
  await openPortal(page, portalId);
  await folderInput(page).setInputFiles(path.join(src, "project"));

  await waitForUploaded(page, 3);
  await expect
    .poll(() => listFiles(dest))
    .toEqual(["project/readme.txt", "project/sub/again/leaf.txt", "project/sub/deep.txt"]);
  expect(fs.readFileSync(path.join(dest, "project/sub/deep.txt"), "utf8")).toBe("nested file");
});

// Overwrite vs autorename are decided server-side when an upload's path collides
// with a file already present at the destination (e.g. a prior session). Within a
// single session the client keeps each queue target unique instead (see the
// "same-name upload in one session" test below).
test("overwrite policy replaces a file already on disk", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  fs.writeFileSync(path.join(dest, "doc.txt"), "stale version on disk");
  const src = tmpDir("ds-src-");
  const portalId = await createPortal(request, { dest, reusable: true, policy: "overwrite" });
  await openPortal(page, portalId);

  await filesInput(page).setInputFiles(writeFile(src, "doc.txt", "fresh upload"));
  await expect.poll(() => fs.readFileSync(path.join(dest, "doc.txt"), "utf8")).toBe("fresh upload");
  expect(listFiles(dest)).toEqual(["doc.txt"]); // replaced in place, no duplicate
});

test("autorename policy keeps the existing file and timestamps the new one", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  fs.writeFileSync(path.join(dest, "note.txt"), "already here");
  const src = tmpDir("ds-src-");
  const portalId = await createPortal(request, { dest, reusable: true, policy: "autorename" });
  await openPortal(page, portalId);

  await filesInput(page).setInputFiles(writeFile(src, "note.txt", "incoming"));
  await expect.poll(() => listFiles(dest).length).toBe(2);

  const files = listFiles(dest);
  expect(files).toContain("note.txt");
  const renamed = files.find((n) => n !== "note.txt")!;
  // Server scheme: name_YYYY-MM-DD_HHMMSS.ext
  expect(renamed).toMatch(/^note_\d{4}-\d{2}-\d{2}_\d{6}\.txt$/);
  expect(fs.readFileSync(path.join(dest, "note.txt"), "utf8")).toBe("already here");
  expect(fs.readFileSync(path.join(dest, renamed), "utf8")).toBe("incoming");
});

test("repeat same-name upload within one session is kept as a distinct file", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  const src = tmpDir("ds-src-");
  const portalId = await createPortal(request, { dest, reusable: true, policy: "overwrite" });
  await openPortal(page, portalId);

  const f = writeFile(src, "clip.txt", "first");
  await filesInput(page).setInputFiles(f);
  await expect.poll(() => listFiles(dest)).toEqual(["clip.txt"]);

  fs.writeFileSync(f, "second");
  await filesInput(page).setInputFiles(f);
  await expect.poll(() => listFiles(dest)).toEqual(["clip-2.txt", "clip.txt"]);
  expect(fs.readFileSync(path.join(dest, "clip.txt"), "utf8")).toBe("first");
  expect(fs.readFileSync(path.join(dest, "clip-2.txt"), "utf8")).toBe("second");
});

test("reusable portal accepts multiple sequential distinct files", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  const src = tmpDir("ds-src-");
  const portalId = await createPortal(request, { dest, reusable: true });
  await openPortal(page, portalId);

  await filesInput(page).setInputFiles(writeFile(src, "one.txt", "1"));
  await expect.poll(() => listFiles(dest)).toEqual(["one.txt"]);

  await filesInput(page).setInputFiles(writeFile(src, "two.txt", "2"));
  await expect.poll(() => listFiles(dest)).toEqual(["one.txt", "two.txt"]);
});

test("one-time portal sends a second visitor to the claimed page", async ({ page, request, browser }) => {
  const dest = tmpDir("ds-dest-");
  const portalId = await createPortal(request, { dest, reusable: false });

  // First visitor claims and uploads successfully.
  await openPortal(page, portalId);
  const src = tmpDir("ds-src-");
  await filesInput(page).setInputFiles(writeFile(src, "only.txt", "claimed by first"));
  await waitForUploaded(page, 1);

  // Second, independent visitor is redirected to the already-claimed view.
  const second = await browser.newContext();
  const page2 = await second.newPage();
  await page2.goto(`/p/${portalId}`);
  await expect(page2).toHaveURL(/\/p\/[^/]+\/claimed$/, { timeout: 15_000 });
  await second.close();
});

test("repeat nested-path upload uniquifies the file, not the directory", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  const src = tmpDir("ds-src-");
  writeFile(src, "proj/readme.txt", "first");
  const portalId = await createPortal(request, { dest, reusable: true });
  await openPortal(page, portalId);

  await folderInput(page).setInputFiles(path.join(src, "proj"));
  await expect.poll(() => listFiles(dest)).toEqual(["proj/readme.txt"]);

  fs.writeFileSync(path.join(src, "proj/readme.txt"), "second");
  await folderInput(page).setInputFiles(path.join(src, "proj"));
  // The duplicate keeps its "proj/" directory and only the filename gains a suffix.
  await expect.poll(() => listFiles(dest)).toEqual(["proj/readme-2.txt", "proj/readme.txt"]);
});

test("cancel while initializing stops the upload before it transfers", async ({ page, request }) => {
  const dest = tmpDir("ds-dest-");
  const src = tmpDir("ds-src-");
  const portalId = await createPortal(request, { dest, reusable: true });
  await openPortal(page, portalId);

  // Hold the init response so the item lingers in "initializing" long enough to
  // click Cancel — the window the cancel-during-init fix guards.
  await page.route("**/api/portals/*/uploads", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 1500));
    await route.continue();
  });

  await filesInput(page).setInputFiles(writeFile(src, "canceled.txt", "should never land"));
  const cancel = page.locator(".queue-row").getByRole("button", { name: "Cancel" });
  await expect(cancel).toBeVisible({ timeout: 5_000 });
  await cancel.click();

  await expect(page.locator(".queue-row.status-canceled")).toBeVisible({ timeout: 5_000 });
  // Give any erroneous PUT time to fire, then confirm nothing was written.
  await page.waitForTimeout(1_000);
  expect(listFiles(dest)).toEqual([]);
});

test("control API is not served on the public listener", async ({ request }) => {
  // The request fixture's baseURL is the public port. Control lives on loopback
  // only, so minting a portal here must fail (no portal created).
  const res = await request.post("/api/control/portals", {
    data: { dest_abs: tmpDir("ds-dest-"), open_minutes: 5, reusable: true }
  });
  expect(res.ok()).toBeFalsy();
  expect(res.status()).toBe(404);
});
