# Birdfy

Self-hosted capture, browsing, and species identification for the Birdfy smart
feeder (NI-8101 / Netvue). One container receives the feeder's uploads and
serves a viewer with on-demand bird ID — no cloud dependency, no account needed.

## Quick start

```sh
docker compose up -d
# then open http://localhost:8086 for the gallery, or use the API:
curl http://localhost:8086/api/days          # captured events
curl -X POST http://localhost:8086/api/identify/2026-11-05/<event_id>   # species
```

To get the feeder uploading here in the first place, see
[`router/README.md`](router/README.md) — then power-cycle the feeder.

## What's in the box

| Component | Path | What it does |
|-----------|------|-------------|
| **Server** | `server/` | Combined capture + browse + species ID in one container |
| **App** | `app/` | Android viewer (phone + TV) — event gallery, video playback, ntfy push, species button |
| **Router** | `router/` | Superseded. The live config is `~/code/nixos-router` |
| **Docs** | `docs/` | Research notes, design docs, handoffs |

## Architecture

```
                  DNS (nftables DNAT)         TLS termination (nginx)
  ┌──────────┐  ──────────────────►  ┌──────────┐  ────────────►  ┌──────────────┐
  │  Birdfy  │     S3 PUT (443)      │  Router  │    HTTP PUT     │              │
  │  Feeder  │  ──────────────────►  │ (NixOS)  │  ────────────►  │   birdfy     │
  └──────────┘                       └──────────┘                 │   :8085      │
                                                                  │   capture    │
  ┌──────────┐      browse API / identify                         │              │
  │  Viewer  │  ◄─────────────────────────────────────────────►   │   :8086      │
  │  App     │                                                    │   browse +   │
  └──────────┘      ntfy push                                     │   species ID │
       ▲        ◄──────────────────  ntfy  ◄──────────────────    └──────────────┘
       └─ notification
```

The feeder's S3 upload domains are DNS-redirected to the router, which
TLS-terminates (the feeder accepts any valid CA cert) and proxies to the capture
port. API and signaling traffic pass through to the cloud so the feeder stays
online. The viewer app talks to the browse port for events, media, and species.

## Server

One Python process, two ports, stdlib only (+ ffmpeg for MP4 remux):

- **`:8085` capture** — accepts the feeder's redirected S3 PUTs, writes
  JPEG/TS + `.meta` to disk, returns S3-compatible responses
- **`:8086` browse** — event API, media serving, HLS playlists, MP4 remux,
  on-demand species identification, ntfy push on new events

### Species identification

`POST /api/identify/<date>/<event_id>` sends the event thumbnail to a public
bird-ID endpoint (no auth, no account) and returns the species. Results are
cached in `species.json` and shown in the gallery.

There's also a paid recognition path (`server/nvts_client.py`) that uses your
Birdfy subscription for higher-quality results. It is a standalone module the
server does not call; see `docs/PROTOCOL.md` for its endpoints and auth.

### Environment

| Variable | Default | Purpose |
|----------|---------|---------|
| `TZ` | `UTC` | Timezone for day folders (e.g. `America/New_York`) |
| `CAPTURE_DIR` | `/data/captures` | Media storage |
| `CACHE_DIR` | `/cache` | MP4 cache + species cache |
| `CAPTURE_PORT` | `8085` | Capture listener |
| `BROWSE_PORT` | `8086` | Browse API listener |
| `MAX_BODY_MB` | `50` | Max upload size |
| `NTFY_URL` | — | ntfy server (enables push; run your own, not included) |
| `NTFY_TOPIC` | — | ntfy topic |
| `NTFY_TOKEN` | — | ntfy bearer token, if your server requires auth |
| `WATCH_INTERVAL` | `4` | Seconds between new-event scans |
| `DEMO_BIRD_URL` | `https://object-detect-bird-demo.netvue.co/demo/bird` | Bird ID endpoint |

## App

Android viewer built without Gradle (WebView + Java, `javac` → `d8` → `aapt2`
→ `apksigner`). Auto-updates via Obtainium from GitHub releases.

### Android TV

The same APK installs on phones and on Android TV — there is no separate TV
package or file format. What makes it a TV app is four manifest declarations:
`leanback` declared but **not** required (so one APK serves both),
`android.hardware.touchscreen` explicitly optional (a TV has none, and without
this it counts as an incompatible device), `LEANBACK_LAUNCHER` on the launcher
activity (or it has no icon in the TV launcher), and a 320×180 banner at
`app/res/drawable-xhdpi/banner.png`. The banner is a *resource*, so `build.sh`
compiles `res/` with `aapt2 compile` before linking; `-A` carries assets only.

On a television the native shell loads the viewer with `?tv=1` and the UI
switches to D-pad focus, 10-foot type and overscan-safe padding. That part is
not cosmetic: a remote has no pointer, so the event cards are focusable and
respond to the centre key rather than being click-only, which would otherwise
leave the gallery unreachable.

See `app/` for source.

## Getting the feeder to upload here

The server is standalone — but the feeder's cloud endpoints are baked into its
firmware, so capturing its uploads means intercepting them on your router. None
of that ships in the container.

The live configuration is **`~/code/nixos-router`**: the per-device `iot` block
in `hosts/router/settings/household.nix`, documented in that repo's
`docs/birdfy-capture.md` and `docs/iot.md`. Read that, not `router/`.

`router/` holds the original OpenWRT implementation — `iptables` DNAT, a
`/tmp/dnsmasq.d` override and an nginx vhost. It is kept because it is where the
three mechanisms were first worked out and the write-up explains *why* each one
is needed, which the NixOS version assumes. It no longer matches the running
router and is not instructions.

The server itself runs on the Kubernetes cluster as well as the NAS;
**[`docs/cluster-migration.md`](docs/cluster-migration.md)** covers what is
deployed where, and the router change still needed to send the feeder's uploads
to the cluster.

## Key findings

- The feeder firmware (`*.vicohome.io`) and the app (`*.nvts.co`) use
  completely different backends
- No TLS certificate pinning — any valid CA cert works for interception
- The feeder queries 8.8.8.8 directly, bypassing DHCP DNS
- Only the S3 upload domains need redirecting; API/MQTT pass through so the
  feeder stays paired and functional
- There's a public, no-auth bird species ID endpoint that works on any JPEG

## Docs

Reverse-engineering notes from working out how this device talks to its cloud.
Most of it is **not** wired into the server and never will be — it is reference
material, kept because it was expensive to derive and cheap to store. Being
unreferenced by the running code is not a reason to delete any of it.

| File | Topic |
|------|-------|
| `docs/ondemand-species-endpoint.md` | Free demo bird-ID endpoint (verified) |
| `docs/nvts-auth-derivation.md` | nvts HMAC-SHA256 auth scheme |
| `docs/recognition-paid-pipeline.md` | Paid recognition pipeline |
| `docs/birdfy-dev-menu.md` | Hidden developer menu in the official app |
| `router/README.md` | Router interception setup and live-stream blocking |
| `docs/PROTOCOL.md` | Endpoints, authentication, and stream formats |

## License

Interoperability research on hardware the author owns. Use at your own risk.
