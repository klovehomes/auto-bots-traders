import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// v39 — same-origin API proxy.
//
// The dashboard is served by `vite preview` on :4173 over HTTPS
// (via `tailscale serve`), while the API is plain HTTP on :8080.
// Browsers refuse a fetch/WebSocket from an https page to an
// http://host:8080 address (mixed content / TLS handshake against a
// plain-HTTP server), which is exactly the live "Could not load bots:
// Failed to fetch" failure. With VITE_API_URL unset, App.tsx now
// uses a relative API base (""), so every API call goes to the same
// origin — and the proxy below forwards it to the API inside the
// Compose network (service name `api`, port 8080).
//
// The `server` block is the same mapping for local dev (`vite dev`),
// where the API runs on the same host: http://localhost:8080.
//
// Route list = every first-segment prefix the dashboard fetches
// (App.tsx + SchwabWizard.tsx), plus /reports, which the API serves
// (report CLI / direct links) even though the dashboard doesn't
// fetch it today. /events carries ws: true because the live stream
// is a WebSocket at /events (GET /events/history rides the same
// prefix). No other route exists on the API that a browser needs.
const apiProxy = (target: string) => ({
  "/bots": target,
  "/control": target,
  "/engine": target,
  "/events": { target, ws: true },
  "/keys": target,
  "/mode": target,
  "/reports": target,
  "/schwab": target,
  "/symbols": target,
  "/weather": target,
});

// Tailscale hostname of the fleet VM (Keith hand-added it to the
// preview config on the VM; v39 carries it in the repo so a rebuild
// doesn't lose it). Vite rejects Host-header values it doesn't
// recognise, so the dashboard must allow this host explicitly.
const allowedHosts = ["full-5-traderbots-app-vm.tailf473c9.ts.net"];

export default defineConfig({
  plugins: [react()],
  server: {
    proxy: apiProxy("http://localhost:8080"),
    allowedHosts,
  },
  preview: {
    proxy: apiProxy("http://api:8080"),
    allowedHosts,
  },
});
