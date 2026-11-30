# Phase v39 — same-origin API proxy (fleet five-bot app)

## The problem this fixes

On the full-5 VM the dashboard is served by `vite preview` on :4173
over HTTPS (via `tailscale serve`) while the API is plain HTTP on
:8080. The old fallback built an absolute
`${protocol}//${host}:8080` URL, which on an HTTPS page is a TLS
handshake against a plain-HTTP server — and dies. That is the live
failure Keith saw: "Could not load bots: Failed to fetch", totals
$0.00, kill switch "state unavailable". The workaround was opening
the dashboard over the plain-HTTP Tailscale IP instead of the secure
hostname.

v39 removes the need for that workaround: with no configured API
base the dashboard talks to its own origin, and `vite preview`
proxies those calls to the API inside the Compose network.

Local commit `0dd3e54` on branch `dev` (one commit ahead of
`origin/dev`, v38 tip `b14fdd0`). **Not pushed — local commits only,
awaiting Keith's push call.**

## What shipped (3 files, nothing else)

### `app/packages/web/vite.config.ts` — the proxy

A shared `apiProxy(target)` map used by both `preview` and `server`:

| Route prefix | Preview target (`vite preview`, :4173) | Dev-server target (`vite dev`) |
|---|---|---|
| `/bots` | `http://api:8080` | `http://localhost:8080` |
| `/control` | `http://api:8080` | `http://localhost:8080` |
| `/engine` | `http://api:8080` | `http://localhost:8080` |
| `/events` (`{ target, ws: true }`) | `http://api:8080` | `http://localhost:8080` |
| `/keys` | `http://api:8080` | `http://localhost:8080` |
| `/mode` | `http://api:8080` | `http://localhost:8080` |
| `/reports` | `http://api:8080` | `http://localhost:8080` |
| `/schwab` | `http://api:8080` | `http://localhost:8080` |
| `/symbols` | `http://api:8080` | `http://localhost:8080` |
| `/weather` | `http://api:8080` | `http://localhost:8080` |

- The route list is every first-segment prefix the dashboard fetches
  (`App.tsx` + `SchwabWizard.tsx`: `/bots`, `/control`, `/engine`,
  `/events`, `/keys`, `/mode`, `/schwab`, `/symbols`, `/weather`),
  plus `/reports`, which the API serves (report CLI / direct links)
  even though the dashboard doesn't fetch it today. Verified by
  grep over the dashboard sources — no other API prefix exists that
  a browser needs. `/avatars` is a static public asset, served by
  preview itself, not proxied.
- `/events` carries `ws: true` because the live stream is a
  WebSocket at `/events` (GET `/events/history` rides the same
  prefix as plain HTTP).
- `preview.allowedHosts` and `server.allowedHosts` both contain
  `full-5-traderbots-app-vm.tailf473c9.ts.net` — the VM's Tailscale
  hostname, which Keith had hand-added to the preview config on the
  VM. v39 carries it in the repo so a rebuild doesn't lose it.

### `app/packages/web/src/App.tsx` — the relative base

- With `VITE_API_URL` empty/unset, `API_BASE` is now `""`
  (relative, same-origin). Previously it fell back to
  `${pageProtocol}//${window.location.hostname}:8080` — the line
  that produced the HTTPS→plain-HTTP failure. That fallback is
  deleted.
- When `VITE_API_URL` IS set, the configured base wins exactly as
  before (verified from the built bundle — see below). The
  Schwab wizard receives the same `API_BASE` (`apiBase={API_BASE}`),
  so its `/schwab/*` calls go through the proxy too.
- `eventsUrlFor` is **unchanged**: `new URL(apiBase,
  window.location.href)` with the protocol swapped to `ws:`/`wss:`.
  With the relative base on the HTTPS page that derives
  `wss://<host>:4173/events` — the WebSocket goes to the same
  origin and the proxy upgrades it to the API. (The implementer
  verified the derivation in Node; the live test below verified the
  upgrade for real through the proxy.)

### `app/packages/web/src/version.ts`

- `BUILD_VERSION` `"v38"` → `"v39"`. The dashboard header will read
  **Build v39** after deploy.

### Nothing else changed

No API, engine, bot, `docker-compose.yml`, or `.env` changes.
No PM-app port (see Deliberate exclusions).

## Verification (all run in the sandbox, 2026-11-30)

- `npm run typecheck` (all workspaces) — **PASS**. Run by the
  implementer and re-run by the verifier (exit 0).
- Production build — **PASS** (implementer). The shipped bundle
  (`app/packages/web/dist`, `index-CZd8PCyQ.js`) was checked by the
  verifier: it contains the `v39` version string, fetches are
  `${API_BASE}/bots` etc. with `API_BASE` compiled to `""`
  (`trimTrailingSlash(("".trim()))`), and the string `:8080` appears
  nowhere in the bundle — no absolute-API fallback survives.
- Configured-base spot check (verifier): a one-off build to a
  **temp directory** (`/tmp/v39-test/dist-configured`, shipped
  `dist/` untouched) with
  `VITE_API_URL=https://api.example.test:8443` baked the base in
  (`trimTrailingSlash(("https://api.example.test:8443".trim()))`)
  and still contained no `:8080` fallback. Build completed in
  4.44s. So setting `VITE_API_URL` still wins exactly as before.

### Live proxy test — the important one

A stub API (tiny Node http server on :8080) answered the real
dashboard paths with canned JSON, each body carrying a
`"v39-stub"` marker so a response seen through the preview origin
could only have come from the stub via the proxy. `vite preview`
ran from the already-built `dist/` on :4173 with `VITE_API_URL`
unset. (Sandbox note: outside Docker there is no Compose DNS, so
the test ran inside a private mount namespace with `api` mapped to
`127.0.0.1` in a throwaway `/etc/hosts` — the change was contained
to that namespace and is gone now. In production `api` resolves
via Docker DNS. The test was run twice — before and after a
sandbox runtime restart — with identical results both times. Full
verbatim log: `~/workspace/v39-verify/live-test.log`.)

Every path through the preview origin (`http://127.0.0.1:4173…`)
returned the stub's response, HTTP 200:

```
GET /bots           → 5 bots (trendia, snapback, vega, wesley, polycrypt9000) + "v39-stub"
GET /control        → {"killSwitch":{"armed":false,"fleetKilled":false},"stub":"v39-stub"}
GET /mode           → {"mode":"sim","stub":"v39-stub"}
GET /keys/status    → {"stub":"v39-stub","providers":{"alpaca":"loaded","kalshi":"loaded"},"source":"file"}
GET /events/history → {"stub":"v39-stub","events":[{"type":"boot","bot":"trendia","message":"stub history event"}]}
GET /schwab/status  → {"stub":"v39-stub","connected":false,"status":"not-connected"}
GET /weather        → {"stub":"v39-stub","condition":"sunny","tempF":72}
GET /reports        → {"stub":"v39-stub","reports":[]}
GET /symbols/search?q=SOXL → {"stub":"v39-stub","symbols":[{"symbol":"SOXL"}]}
POST /engine/restart → {"stub":"v39-stub","ok":true}
```

The stub's own request log confirms each of those requests (plus
the WebSocket upgrade below) arrived at the stub — the proxy
forwarded them, it didn't just serve the config text.

- Dashboard page: `GET /` → HTTP 200, 428 bytes,
  `<title>Trader Bot Landscape — Trading Bot Valley</title>`.
  SPA fallback intact: `GET /some-spa-route` → HTTP 200, byte-
  identical to `/`.
- **WebSocket `/events` through the proxy: VERIFIED LIVE, not just
  code-verified.** A `ws` client connected to
  `ws://127.0.0.1:4173/events`: the upgrade completed
  (`[ws-client] open (upgrade through preview proxy OK)`) and the
  stub's frame arrived:
  `{"type":"v39-stub-ws","message":"hello-via-proxy"}`. The stub
  logged `UPGRADE /events`.
- Cleanup: stub and preview stopped; ports 8080 and 4173 confirmed
  free afterwards.

### Regression — every suite at its v38 count

All suites run from `app/` with `tsx`; every suite exited 0 and
every count matches its v38 value exactly — no differences to
investigate. Full per-suite logs:
`~/workspace/v39-verify/regress/`.

| Suite | Result | v38 | Match |
|---|---|---|---|
| tools/test-reports-v34.ts | 38/38 | 38 | ✓ |
| tools/test-reset-v22.ts | 21/21 | 21 | ✓ |
| tools/test-smoke-v21.ts | 11/11 | 11 | ✓ |
| tools/test-keys-v21.ts | 32/32 | 32 | ✓ |
| tools/test-keys-v21-1.ts | 34/34 | 34 | ✓ |
| tools/test-history-v19.ts | 25/25 | 25 | ✓ |
| tools/test-landscape-v18.ts | 15/15 | 15 | ✓ |
| tools/test-weather-v24.ts | 32/32 | 32 | ✓ |
| tools/test-option-contracts-v23.ts | 21/21 | 21 | ✓ |
| tools/test-schwab-v37.ts | 153/153 | 153 | ✓ |
| engine/harness/mode-harness.ts | 47 passed, 0 failed | 47 | ✓ |
| engine/harness/snapback-harness.ts | 56 passed, 0 failed | 56 | ✓ |
| engine/harness/vega-harness.ts | 59 passed, 0 failed | 59 | ✓ |
| engine/harness/wesley-harness.ts | 27/27 | 27 | ✓ |
| engine/harness/polycrypt-harness.ts | 40/40 | 40 | ✓ |
| engine/harness/kalshi-harness.ts | 20/20 | 20 | ✓ |
| engine/harness/trendia-harness.ts | 8 passed, 0 failed | — (no v38 baseline given) | n/a |

Total: **639 checks, 0 failures.** (The trendia harness has no
v38 count in the handoff to compare against; it passes 8/8 and
v39 touches no engine code, so there is nothing to explain.)

## Deliberate exclusions

- **No PM-app port (deferred).** The Prediction Markets Assistant
  app has the identical `API_BASE` shape and will hit the same wall
  if it is ever put behind `tailscale serve` HTTPS — but its VM is
  currently reached over plain HTTP and works, so porting the proxy
  there is deferred, not forgotten. Flagged here so it isn't lost.
- **No API/engine/bot changes.** The fix is entirely in how the
  dashboard addresses the API; the API itself never needed to
  change (no CORS change, no TLS on the API, no Compose change).

## Deploy — Keith's steps on the full-5 VM

1. **`git checkout -- packages/web/vite.config.ts` FIRST** — this
   discards his hand edit to that file. The repo version now
   contains the same hostname
   (`full-5-traderbots-app-vm.tailf473c9.ts.net` in `allowedHosts`),
   so nothing is lost by discarding it. Do this before pulling,
   or the pull will conflict on that file.
2. `git pull` (brings in v39: `0dd3e54`, plus this delivery doc).
3. In `app/`: `docker compose up -d --build` (rebuilds the web
   image so the new `VITE_API_URL`-empty bundle and the proxy
   config take effect).
4. Open the secure
   `https://full-5-traderbots-app-vm.tailf473c9.ts.net/` and
   confirm the bots load, totals are non-zero, and the kill switch
   shows its state (no "Could not load bots", no "state
   unavailable"). The dashboard header will read **Build v39**.
5. `API_URL` in his `app/.env` **stays empty** — the relative base
   + proxy is now the path, and the empty value is what selects it.
   The plain-HTTP Tailscale-IP workaround becomes unnecessary; the
   secure hostname is the way in.

## What remains

- Push: v39 is a local commit only (`0dd3e54`, + this doc to
  follow as a second local commit). Pushing is Keith's call, as
  with v38.
- The live proof on the real VM is step 4 above — the sandbox
  verified the proxy against a stub API, not against the real
  API service. If bots still fail to load over the secure
  hostname after deploy, the proxy target (`http://api:8080`
  inside the Compose network) is the first thing to check.
- PM-app port stays deferred (see above).
