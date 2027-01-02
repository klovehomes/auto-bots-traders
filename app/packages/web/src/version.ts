// Build version displayed under the "Prediction Markets Assistant"
// header, so anyone looking at the dashboard can tell at a glance
// which build they are looking at (a stale build on the Mac or a VM
// has bitten more than once).
//
// The checked-in default below is bumped once per phase build (v20,
// v21, ...; PM8 is v25, PM9 is v26, PM10 is v27, PM11 is v28,
// PM12 is v29, PM13 is v30, PM14 is v31,
// PM15 is v32, PM16 is v33, PM17 is v34). A build can override it without editing this
// setting the Vite env var VITE_BUILD_VERSION at build time — e.g. to a
// git short SHA for local builds. Docker Compose passes the app .env
// var BUILD_VERSION through as VITE_BUILD_VERSION (same pattern as
// API_URL → VITE_API_URL); blank/unset keeps the default.
const override = import.meta.env.VITE_BUILD_VERSION as string | undefined;

export const BUILD_VERSION: string =
  typeof override === "string" && override.trim() !== ""
    ? override.trim()
    : "v34";
