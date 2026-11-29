# Moving the capture server to the Kubernetes cluster

The capture server ran on the QNAP under Portainer from the start. On
2026-11-28 it also began running on the Talos cluster, managed by Argo CD out
of `~/code/terraform_homecloud` (`deploy/config/birdfy/`, commit `015c6a0`).

The move is deliberately in two stages, because the feeder is the one client
here that cannot tolerate a bad gateway: it has no retry queue worth the name,
so an upload that does not get a 2xx is an event that no longer exists, and
nothing reports it. The gallery quietly stops filling.

| Stage | What changes | Where |
|---|---|---|
| 1 — done | The app runs on the cluster and serves the viewer | `terraform_homecloud` |
| 2 — pending | The router sends the viewer and the uploads to the cluster | `nixos-router` |

Until stage 2, **the QNAP container is still the live one**: the feeder uploads
to it, and it is the copy that has today's birds. The cluster copy holds a
snapshot taken during stage 1 and will be re-synced at cutover.

## Stage 1, as deployed

- Image `192.168.1.2:30500/birdfy:<git sha>`, built from `server/` and pushed
  to the cluster registry (plain HTTP, so `podman push --tls-verify=false`).
- One 20 GiB `local` volume holds `captures/` and `cache/`. `RETENTION_DAYS=14`
  deletes day folders after two weeks, so the whole dataset stays near 200 MiB
  and is not backed up — it deletes itself by design.
- Runs unprivileged (uid 1000). The server writes only under its two mounts,
  so nothing needed changing in the image.
- ntfy publishing uses a scoped token (ntfy user `birdfy`, write-only on
  `birdfy` and `birdfy-*`) in a sops-encrypted Secret. Before 2026-11-29 the
  server sent no credential at all and every publish was a 403, which only
  ever showed up as one line in the log (`terraform_homecloud` `29493a8`).
- Two `HTTPRoute`s are already in place and already list the names they will
  eventually answer. They are inert until the router sends those names to the
  gateway, so they changed nothing about how captures were stored:

| Route | Host names | Backend |
|---|---|---|
| `web` | `birdfy.k8s.dnavinci.com`, `birdfy.dnavinci.com` | service port 8086 |
| `capture` | `nvs-us-east-1-{motioncapture,videomotion}.s3.amazonaws.com` | service port 8085 |

`birdfy.k8s.dnavinci.com` works today with no router change, because the
router already forwards the whole `*.k8s` block to the gateway.

## Stage 2: what the router has to do

Two backend addresses in `hosts/router/settings/household.nix`, both pointed at
the cluster gateway `192.168.1.2:30080`:

1. **Line 32**, the `birdfy` entry in `proxies`: `http://${nas}:8086`. Keep
   `lanOnly = true` and `maxBody = "1G"`.
2. **Line 124**, `iot.birdfy.intercept.backend`: `http://${nas}:8085`. Keep
   `maxBody = "100m"` and leave the DNS and TLS handling alone — the host-name
   mismatch is the mechanism, as `docs/birdfy-capture.md` says.

Note `${nas}` is a `let` binding but **`k8s` is not**: the `k8s =
"192.168.1.2"` at line 65 is an entry in `lanNames`, not a variable. The
existing `apps.k8s` proxy entry writes the literal `http://192.168.1.2:30080`.
With three uses of the same address, a new `let` binding is probably worth it,
but that is a style call for whoever owns the file.

### Why this is safe to do

The one thing that could have silently eaten every upload is the `Host` header,
because the cluster gateway routes on it and nothing else. `iot.nix` sets only
`X-Real-IP` and `X-Forwarded-For`; if `Host` were left to nginx's default of
`$proxy_host`, the cluster would receive `Host: 192.168.1.2:30080`, match no
route, and 404 every upload.

It does not, because `nginx.nix` sets `recommendedProxySettings = true`, which
emits `proxy_set_header Host $host`. Verified live rather than inferred, on
2026-11-29, by sending one upload through the real intercept:

```sh
curl -k -X PUT --resolve nvs-us-east-1-motioncapture.s3.amazonaws.com:443:192.168.1.1 \
  --data-binary @some.ts \
  https://nvs-us-east-1-motioncapture.s3.amazonaws.com/TEST/CAM/PROBE/slice_1024_0_0.ts
```

The capture server recorded `host:
nvs-us-east-1-motioncapture.s3.amazonaws.com`, so the name survives the proxy
intact. The same PUT shape against the gateway directly also returns an
S3-shaped 200 and lands on disk, so both halves of the path are proven.

### Rollback

Revert the two lines. The QNAP container stays running and untouched until
uploads are confirmed arriving on the cluster, so the exposure is only the
window the bad config is live, and recovery is a deploy rather than a rebuild.

## After cutover

Owned by whoever runs the birdfy repo, not the router:

1. Confirm uploads are landing: `curl -s https://birdfy.dnavinci.com/api/days`
   shows today, and the cluster pod's log shows no 403s.
2. `rsync` the days the QNAP captured between the stage 1 snapshot and the
   cutover.
3. Remove the `birdfy-capture` stack from Portainer and its row from the
   `home_docker_dev` repo.
4. Update the migration tracker in `terraform_homecloud/README.md` §11.

Two things in `nixos-router/docs/birdfy-capture.md` go stale at cutover and are
that repo's to fix: line 5 (`192.168.1.4:8085` uploads, `:8086` browse) and
verification step 5 (`curl http://192.168.1.4:8086/api/days`). Steps 1–4 stay
correct, since the DNS and nftables side does not change.
