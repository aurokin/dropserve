// Ports shared by the Playwright config (which starts `dropserve serve` on the
// public port) and the specs (which mint portals on the loopback control port).
// The control plane binds the public port + 1 — see internal/config.ControlAddr
// — so deriving CONTROL_PORT here keeps the test in lockstep with PUBLIC_PORT
// and the server, instead of hard-coding two numbers that can drift apart.
export const PUBLIC_PORT = 18099;
export const CONTROL_PORT = PUBLIC_PORT + 1;
