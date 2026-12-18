# Keeping official updates compatible with the fork

The current official baseline is [Stremio/stremio-shell-ng main at 22144f3](https://github.com/Stremio/stremio-shell-ng/commit/22144f31f911718d8c4ccf83a83b3a3871933691)
(official shell 5.0.31, streaming server 4.24.0). Expanded 5.3.0 includes the
mini player, audio output reporting, delay and passthrough support. Keep the
passthrough fallback on its own mpv client so the main event loop can match
playlist entries to playback presets during rapid source changes.

Expanded uses its own installer, release tags, and GitHub updater. The upstream
signed installer path runs only with an explicit shell update endpoint.
The Expanded updater and Library storage still use SHA-256 directly, and the
GitHub release client uses reqwest's blocking and JSON features.

## Bundled mpv

Expanded 5.3.1 bundles [mpv v0.42.0-289-gaf46702b0 from zhongfly/mpv-winbuild](https://github.com/zhongfly/mpv-winbuild/releases/tag/2026-12-17-af46702b05)
for x64 and ARM64. The libmpv DLLs are repackaged in the two existing
architecture-specific ZIPs. The updated libplacebo renderer supports
[edge feathering](https://libplacebo.org/options/#edge_feather). Keep that
support when updating the DLLs and run the rendered seam checks in
tests/black_bar_detection.py against the package.

## Integration workflow

Start an integration branch from the fork's current `main`, fetch official
`upstream/main` without importing its tags, and merge it normally. Preserve both
histories. Review every overlap with the fork's code instead of resetting the
fork to upstream or using a blanket conflict strategy.

Keep Library integration in `ezra_library.rs` and `ezra_assets/fork-lists.js` /
`library_adapter.js`, and playback controls in `ezra_playback.rs` and its assets.
Keep artwork compatibility in `ezra_assets/artwork.js` and episode numbering/
metadata logic in `ezra_assets/episode_artwork.js`. Library and artwork factory
wrappers preserve the original factory's `toString` contract so they can
compose without hiding component signatures from each other.
Review changes to the native message routing, player initialization, app profile,
installer identity and packaging as well as direct edits to those modules.

## Checks before merging or releasing

- Run `node tests/hosted-next-popup.cjs` with the browser tools below. It checks
  the actual hosted player's timing expression with Auto Play on/off, popup
  Disabled, seeking, dismissal, live TV and final episodes. It also verifies that
  native end/navigation callbacks remain unchanged and Skip Outro does not overlap
  the manual prompt. Keep `next_episode.js` before the artwork adapters so their
  factory wrappers compose. Unrecognized player contracts retain native behavior.

- Run Windows formatting, clippy and Rust tests, including the player message
  contract and server lifecycle tests.
- Run `node --test tests/ezra-core.test.cjs tests/episode-artwork.test.cjs`. This checks plain/memoized poster
  components, list-loading recovery, saved membership and playback shortcuts.
  Episode checks cover absolute numbering, specials, missing URLs, incomplete
  season catalogs, distinct adjacent episodes and cached credential-free metadata.
- Run the hosted Library check below. It checks actual current Stremio components
  using dummy Library data and an in-memory bridge in a fresh browser profile.
- Run `node tests/hosted-artwork.cjs` with the same browser tools. It renders the
  actual Home, poster, episode-picker, player episode-drawer and next-video
  components with synthetic images. It checks missing URLs, HTTP failures,
  fallback ordering, placeholders, watched-state blur and episode changes.
- Run `python tests/black_bar_detection.py --dll libmpv-2.dll --ffmpeg bin/ffmpeg.exe`.
  This renders actual video and checks blur, FSR, crop resizing, no-bar safety,
  restoration and per-video reset. Use `--hardware` on a machine with a supported
  D3D11 GPU to additionally test GPU-processing toggles and 8/10-bit output.
- For a release, complete installer and portable startup/payload checks and verify
  the published package checksums. Keep fork tags under `custom-v<version>`.

The continuous-integration and fork-release workflows run these checks. A failure
needs investigation; do not remove a failing compatibility check simply to publish.

## Hosted Library check

Use Node 20+ and Microsoft Edge on Windows. From the repository root:

```powershell
npm install --prefix .ci-tools --no-save --ignore-scripts --no-audit --no-fund playwright@1.62.1
$env:NODE_PATH = "$pwd/.ci-tools/node_modules"
node tests/hosted-library.cjs
node tests/hosted-artwork.cjs
node tests/hosted-expanded-tools.cjs
```

`STREMIO_TEST_BROWSER` can select another installed Chromium browser. The test
does not use a real account, user profile, private stream, or streaming provider.
Its Library saves stay in memory. It requires access to the public Stremio WebUI;
distinguish a service outage from an interface-contract change when it fails.

The **Hosted Stremio compatibility** workflow runs these checks and the manual
next-episode test daily on the default branch. The updater and Playback Tools
test opens the real Settings and Player routes and checks the updates panel,
theme changes, dialog recovery and redacted report using a simulated native bridge.

The web interface is hosted separately and can change after a desktop release.
Tests reduce regression risk; they cannot guarantee every future remote change
will be compatible. The runtime compatibility notice should remain available when
the Library adapter cannot recognize the interface, preserving saved lists.
