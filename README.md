# @stardustproof/c2pa-bridges

Player-agnostic C2PA validation bridges for **hls.js**, **Shaka Player**,
and plain **MP4** video. Forked from
[`@nettrek/c2pa-hls-bridge`](https://github.com/ARD-C2PA-SAMPLES/C2PA-hls.js-validation)
(MIT, by netTrek GmbH & Co. KG / Westdeutscher Rundfunk Koeln).

## What this fork adds vs upstream

- **`C2paShakaBridge`** — DASH + HLS via Shaka Player's response-filter
  API, including init+media segment routing and per-fragment time
  mapping via `context.segment.getStartTime()` / `getEndTime()` (with
  a synthetic-ordinal fallback for the first-HLS-segment edge case).
- **Shape B trust anchors** — `C2PAConfig` exposes
  `userTrustAnchors`, `systemTrustAnchors`, `trustConfig`, and
  `allowedList`. Operator-supplied PEMs go into c2pa-rs's
  `user_anchors` slot; the C2PA conformance bundle (when supplied)
  goes into the system `trust_anchors` slot. Verifier produces
  `signing certificate trusted, found in User trust anchors`.
- **Per-call settings plumbing** — bridges pass settings on every
  `c2pa.reader.fromBlob[Fragment]` call. Required because
  `c2pa-wasm/src/wasm_reader.rs::from_stream_fragment` only consults
  thread-local SETTINGS when an explicit Context is built.
- **`initC2PA` retry-without-trust** — when a trust-list URL 503s,
  retries `createC2pa` once with `settings: undefined` so the player
  still renders.
- **Public `C2paManifestHelper.getStore()`** accessor for external
  UIs that need the raw `ManifestStore` shape.
- **`C2paMp4Bridge.getTamperedWithIntervals()`** correctly returns
  `[]` for valid manifests (vs the upstream stub that returned a
  full-timeline interval).
- WASM dependency repointed to `@stardustproof/c2pa-{web,types}`,
  our fork of c2pa-js v2 carrying 8 c2pa-rs CAWG-identity-assertion
  patches.

## Repo layout

This is the upstream-PR-eligible standalone fork. Day-to-day
development of these bridges happens in the
[`stardustproof-c2pa-player`](https://github.com/mstattma/stardustproof-c2pa-player)
workspace under `packages/c2pa-bridges/`. Changes are mirrored here
for upstream contribution and eventual npm publication.

Branches:

- `main` — verbatim mirror of upstream
  [`ARD-C2PA-SAMPLES/C2PA-hls.js-validation`](https://github.com/ARD-C2PA-SAMPLES/C2PA-hls.js-validation)
  `main`. Used as the base for upstream PR branches.
- `stardustproof/main` — the Stardustproof flavor: full bridges
  with Shaka adapter, Shape B trust, scope renamed to
  `@stardustproof/`. The intended publish source for
  `@stardustproof/c2pa-bridges`.
- `feat/*` — upstream PR candidates, branched off `main` (not
  `stardustproof/main`) so diffs against upstream stay clean.

## Trust list semantics (Shape B)

Operator-supplied CAs go into c2pa-rs's `user_anchors` slot. The
C2PA conformance bundle (CAI) goes into the system `trust_anchors`
slot. The verifier consults `trust_anchors` first; on miss, falls
through to `user_anchors`. The result distinguishes
`TrustAnchorType::System` vs `TrustAnchorType::User` in the
explanation string.

`systemTrustAnchors` defaults to undefined because the canonical
`https://contentcredentials.org/trust/anchors.pem` URL does not
serve CORS headers and cannot be fetched from a browser context.
Consumers who want the CAI bundle must proxy it same-origin and
pass the proxy URL.

c2pa-web URL gotcha: `settingsToWasmJson`'s `isUrl` helper checks
`str.startsWith("http")`. Relative paths silently pass through to
the wasm parser as inline PEM, fail the parser, and result in an
empty trust list. Pass absolute URLs (e.g.
`${window.location.origin}/api/certs/ca/bundle`) OR inline PEM
strings.

## License

MIT. See [LICENSE](LICENSE) for full attribution to upstream
sources.

## Supporters

The original `@nettrek/c2pa-hls-bridge` is supported by
Westdeutscher Rundfunk, CCAV (Competence Center Audio and Video).
This fork is maintained by Stardustproof contributors.
