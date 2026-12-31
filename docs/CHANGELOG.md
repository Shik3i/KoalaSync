
# KoalaSync Changelog

All notable changes to the KoalaSync browser extension and relay server.

---

## [v3.7.4] — 2026-12-31

### Fixed
- **Extension: seek threshold lowered to 1s** — `MIN_SEEK_DELTA` is now 1.0s (was 2.0s) for the local micro-seek filter, remote-seek guard and drift checks, so real user seeks of 1s+ are never swallowed while 0.1–0.3s Emby HLS buffer-hole nudges stay filtered.
- **Extension: shorter copy-logs toast** — copying the debug report now only shows "Copied!" (2s) instead of a multi-line summary.
- **Extension: confirm before clearing logs** — first click on *Clear* arms a red "Click again to clear" state for 4s; only a second click clears the log output. Localized in all 15 languages.

---

## [v3.7.3] — 2026-12-31

### Fixed
- **Extension: ignore remote micro-seeks from legacy peers** — A peer on an extension older than 3.7.1 still relays every Emby/HLS 0.1–0.3s segment-gap nudge as a real `SEEK`; receivers (including fixed 3.7.2 clients) applied those and stuttered/skipped every few seconds. Incoming remote SEEKs whose target already lies within the 2s relay threshold of the local playhead are now acknowledged without touching the player and logged as legacy micro-seeks.

---

## [v3.7.2] — 2026-12-31

### Fixed
- **Extension: seek echo & keyframe snapping** — Remote/page-API seeks now record `expectedSeekTime` (including Netflix/Disney+ bridge seeks), keep the echo-suppression window armed for the full bridge timeout, and accept keyframe-snapped landings up to 5s around the requested target instead of echoing the settled position back to the room. Expected seeks expire after 15s. A settled seek that never left the micro-seek threshold is no longer relayed.
- **Extension: seek baseline during stalls and hidden tabs** — `waiting` now freezes the wall-clock projection in `getSeekBaseline()`, and seeks observed while the tab is hidden are absorbed into the baseline, so buffering pauses and background-tab throttling can no longer turn 0.1s HLS segment gaps into fake multi-second seeks. Seek state resets on `emptied`, source changes and teardown.
- **Extension: stale play/pause trailing flush & ended-video quarantine** — Incoming remote/canonical commands cancel a pending coalesced play/pause flush so it cannot invert the room state, and `ended` no longer marks single films/YouTube videos as transition-like (which blocked replay/seek for 30s). Scheduled Start only broadcasts `PLAY` after the local player confirmed it applied the play command.
- **Extension: audio route survives bfcache/unmount** — `closeAudioContext()` suspends instead of closing while a `MediaElementSource` is bound, so the same video element resumes instead of staying permanently silent.
- **Extension: MV3 reconnect & sequence integrity** — Boot recovery (`FORCE_SYNC_EXECUTE`, lobby timeout cancel, countdown timers) now runs after `localSeq`/`eventQueue`/`lastSeqBySender` are restored; ping-timeout reconnects preserve the event queue, lobby and Force Sync state; per-sender sequence guards reset on peer join/reconnect, room change and exit; `FORCE_SYNC_ACK` is sent through the queue (no more higher-seq ACKs overtaking queued `PLAY`); a legacy lobby cancels immediately when its initiator leaves; the receiver-side host-only gate lets the server-authorized Force Sync initiator's `EXECUTE` through; live commands stay queued until canonical ROOM_DATA recovery resolved.
- **Relay: dedupe, stale state and countdown rooms** — Dedupe replacement no longer broadcasts `left` or dissolves the active lobby; stale episode lobbies (5m) and unresolved Force Sync targets (60s) expire and no longer block new Episode Sync v2 transactions; manual playback supersedes an executing v2 transaction; Scheduled Start enforces the shared 3s minimum lead time; rooms with an active countdown, lobby or sync transaction are not closed by the 2h inactivity sweep, and only validated relay frames refresh `lastActivity`.

### Tests
- Added regression guards for the seek/keyframe/stall paths, background restore/reconnect ordering, relay dedupe/TTL/cleanup behaviour and the v3.7.2 source invariants.

---

## [v3.7.1] — 2026-12-31

### Fixed
- **Extension: Stop relaying HLS/DASH segment-gap micro-seeks (Emby & MSE players)** — `handleSeeked` and `handleSeeking` previously compared the current time against a stale `lastReportedSeekTime` that was never updated during normal playback. After minutes of watching, tiny 0.1–0.3s segment-gap nudges emitted by Emby's HLS player produced huge fake deltas (e.g. `Δ1033.64s`, `Δ57.06s`, `Δ6.01s`) and relayed spurious seeks to peers. Playback progress is now sampled via `timeupdate`, `play`, `playing`, and `pause` (with bounded wall-clock projection, ignored while `seeking`, and reset on `emptied`/player swap) so genuine micro-seeks stay filtered while real user seeks continue relaying reliably.

### Changed
- **Website: Microsoft Edge Add-on link & tutorial polish** — Added a subtle localized *Also available for Microsoft Edge* link beneath all three Chrome download CTAs (`template.html` hero & bottom CTA, `tutorial.html` bottom CTA) across all 15 locales. Added the 1:1 *Scheduled Start* card to the interactive Sync tab sandbox on `/tutorial`, a compact `#countdown` callout strip, promoted `#guide-countdown` to Guide #3, and enabled `/tutorial#countdown` auto-open.
- **Docs & Store Listing** — Rewrote the English Chrome Web Store description (`assets/StoreAssets/StoreDescription.md`) to cover Room Chat (E2EE), Scheduled Start, Host Control, Audio Boost, KoalaHUD, Themes, and the 15-language Help Center while trimming repetition; added timestamped cues (*drinking games & special moments*) to `docs/ROADMAP.md`.

### CI
- **Release workflow** — Fixed a GHCR eventual-consistency race in `.github/workflows/release.yml` by waiting for 3 consecutive HTTP 200 manifest reads (+ `docker buildx imagetools inspect`) and adding a 15s fallback retry before `actions/attest@v4`, and deduplicated the `latest` Docker tag via `flavor: latest=true`.

---

## [v3.7.0] — 2026-12-31

### Added
- **Extension & Relay: Synchronized Scheduled Start / Countdown** — Added a *Scheduled Start* card under **Sync** supporting both relative countdowns (`T- HH:MM:SS` with `+1m`, `+5m`, `+15m`, `+1h` quick presets) and exact local clock times (`HH:MM:SS`, automatically rolling past times to tomorrow — perfect for exact midnight movie cues). Syncs across the room via the `scheduled-start` relay capability using `remainingMs` (immune to client clock skew), delivers active countdowns to late joiners via `ROOM_DATA`, respects `host-only` mode and co-hosts, survives MV3 worker suspension via `chrome.alarms` backup, and displays a performant in-video KoalaHUD countdown pill (with amber warnings when a tab or video is missing, autoplay-block fallback toast, and zero-IPC local ticking).
- **Website: 15-language Help Center (`/help`)** — Localized the full Help Center across all 15 supported languages (`en`, `de`, `fr`, `es`, `it`, `nl`, `pl`, `pt`, `pt-BR`, `tr`, `ru`, `ja`, `ko`, `zh`, `uk`) with complete `hreflang` clusters, language switcher support, matching `FAQPage` / `BreadcrumbList` JSON-LD, localized `sitemap.xml` entries with Git-derived `lastmod` dates, and language-aware Help links across the landing and tutorial pages.

### Changed
- **Website: 9th animated FAQ guide (`#guide-countdown`)** — Added an interactive 1:1 tutorial guide for *Scheduled Start / Countdown* covering exact clock entry, amber missing-video warning, and green ready HUD states; extended `scripts/test-mockup-parity.mjs` to enforce parity.

---

## [v3.6.1] — 2026-12-31

### Fixed
- **Relay: Solo waiting host no longer evicted after 5 minutes** — Valid `PING` frames now refresh `peerData.lastSeen` without extending `room.lastActivity`, solo rooms keep the full 2-hour room inactivity TTL while waiting for invited friends, and waiting hosts receive a fresh grace window when the first peer joins (`solo -> multi`). Multi-peer rooms continue pruning silent ghost peers after 5 minutes.
- **Website: 1:1 mockup parity & animated FAQ guides** — Replaced the obsolete *Drift tolerance* Settings tab in both `/tutorial` and `/join` sandboxes with the 5 real extension accordion groups, added 8 collapsible animated 1:1 FAQ guides (Room Chat, Audio Compressor & Boost, Privacy, Host Control & Co-Host, Themes, Episode Auto-Sync & Emby, Domain Blacklist, In-Video Activity Popups), streamlined the static chat callout (preserving `#chat`), removed duplicate check/cross icons from clarity headings, added `scripts/test-mockup-parity.mjs`, and documented mandatory extension/mockup parity in `AGENTS.md`.
- **CI & tests** — Classified `toast-overlay.js`, `sync-store-badges.mjs`, and `test-mockup-parity.mjs` in `scripts/coverage-plan.mjs`, and hardened `tests/e2e/popup-invite-paste.spec.mjs` to await accordion input visibility and focus before paste.

### Security
- **Relay dependencies** — Bumped `ws` in `server/package-lock.json` from `8.23.1` to `8.23.4` (`0` production vulnerabilities).

---

## [v3.6.0] — 2026-12-27

### Added
- **Extension: Emby Next Episode support & opt-in 1s auto-skip** — Detects the Emby Web Client via DOM markers (explicitly rejecting Jellyfin) on any self-hosted domain/port. Quarantines manual *Next Episode* clicks to prevent stray pauses, automatically follows the strictly next episode during an active room lobby, adds an opt-in **Emby: Auto-Skip Next Episode** setting (default off under *Playback & Sync*) that clicks *Next Episode* 1 second after it appears while connected in a room (respecting *Keep Watching*, paused/ended state, active lobbies, and `host-only` guests), and exposes live Emby detection diagnostics in the Status and Dev tabs.
- **Extension: Tutorial link in popup header** — Opens the localized step-by-step tutorial page directly from the popup header.
- **Website: Interactive 15-language tutorial sandbox & error reference page** — Added `/tutorial` (including a 1:1 popup sandbox, clarity strip, encrypted room chat guide with `#chat` deep-link, privacy link, and `FAQPage` JSON-LD), an animated join-page tutorial, and `/errors`.

### Changed
- **Website: Mobile & desktop rendering performance** — Replaced the live SVG `feTurbulence` film grain with a static PNG data URI, removed scroll-driven blurs and heavy `hue-rotate`/`box-shadow` loops, paused offscreen hero/demo animations via `IntersectionObserver`, and throttled scroll-hash updates (`data-hash-track="false"` on `/tutorial#chat`).
- **Extension & Relay: Audit remediation & Episode Lobby hardening** — Hardened Episode Sync v2 intent classification and keyframe tolerance, added SPA/video-swap grace handling and clearer vanished-tab errors, fixed rate-limiter cap eviction to scan past live entries (`server/rate-limiter.js`), and documented `TRUST_PROXY=2` for two-hop proxy chains in `server/.env.example` and `server/README.md`.

### Security
- **Dependencies & hardening** — Updated vulnerable npm dependencies including patched `css-what` and `vite` overrides, plus full audit remediations across server, extension, and website.

---

## [v3.5.0] — 2026-11-12

### Added
- **Extension: Localized What's New dialog** — Shows a localized release-highlights modal once per `MAJOR.MINOR` version after onboarding is complete (tracked via `lastReadChangelogVersion` in `chrome.storage.sync`, automatically ignoring `.PATCH` bugfix releases), and reopens anytime when clicking the version pill in the popup header, with a direct link to the full `docs/CHANGELOG.md` on GitHub.

### Changed
- **Extension: Chat unread badge limited to real messages** — Room and playback activity events (`play`, `pause`, `seek`, `force_sync`, `joined`, `left`) remain visible in the chat timeline with timestamps but no longer increment the unread badge on the collapsed chat bubble. Incoming real chat messages also trigger a subtle pulse on the collapsed chat bubble (respecting `prefers-reduced-motion`).
- **Extension & Relay: 5-minute Episode Lobby timeout & live countdown** — Raised `EPISODE_SYNC_V2_LOAD_TIMEOUT` (from 120s) and `EPISODE_LOBBY_TIMEOUT` (from 60s) to 300 seconds (5 minutes) so episode transitions do not time out when one participant skips the outro while others let it play out, and added a live `M:SS` countdown in the popup Episode Lobby card.

### Fixed
- **Extension & Relay: Join/leave race and same-socket rejoin recovery ([#59](https://github.com/Shik3i/KoalaSync/issues/59))** — Awaits `LEAVE_ROOM` completion in the popup, clears persisted room credentials before target-tab teardown so rapid Leave → Join cannot overwrite the newly joined room, initializes canonical media recovery when joining over an already-open socket, and re-emits `ROOM_DATA` on same-socket same-room `JOIN_ROOM` instead of ignoring it silently.
- **Extension: Autoplay initial `PLAY` detection & out-of-sync indicator** — Emits `PLAY` via `playing` when a video starts autoplaying before `currentTime` was ready or before listeners attached (without echoing remote commands or buffering resumes), and highlights the popup Sync button whenever peers on the same video diverge by playback state or more than 5 seconds.

---

## [v3.4.0] — 2026-11-07

### Added
- **Apple TV+ playback sync** — Remote play, pause, and seek commands now work reliably on Apple TV+ by routing actions through the player's controls and verifying playback progress.

### Fixed
- **Popup activity log scrolling** — Logs in the Status tab now appear in chronological order and automatically scroll to the latest entry while keeping your scroll position when reading older entries.
- **Remote control button icons** — Removed the duplicate play/pause icon shown while a remote playback action is in progress.

---

## [v3.3.3] — 2026-10-26

### Security
- **Development dependencies** — Raised `fast-uri` override to `>=3.1.9` in `package.json` to resolve Dependabot advisories #49, #50, #51, and #52 ([GHSA-j55m-48p2-h2v8](https://github.com/advisories/GHSA-j55m-48p2-h2v8)).

---

## [v3.3.2] — 2026-10-26

### Security
- **Patch CVE-2026-111497 (Brotli / "Node2Shell")** — Enforced Brotli dependency overrides to `>=1.2.1` in `package.json` to mitigate the out-of-bounds write / remote code execution vulnerability in the native Brotli C-decoder ([CVE-2026-111497](https://www.aikido.dev/blog/python-packages-vulnerable-node2shell-brotli-cve-2026-111497)). Also pinned `brotli>=1.2.1` in `website/tools/subset-flag-font.mjs` and `subset_flag_font.py`.
- **Relay server dependencies** — Resolved `body-parser` advisory in relay server (`server/package-lock.json`).

---

## [v3.3.1] — 2026-10-17

### Changed
- **Paste invite links joins directly** — Pasting an invite link (Ctrl+V) now works on any popup tab, joins the room immediately and confirms with a toast. Anything else pasted shows an "invalid invite link" toast; while already in a room, a hint to leave first appears.

---

## [v3.3.0] — 2026-10-16

This release lets participants open each other's video with one click, accepts
pasted invite links from any domain, and makes chat available as soon as a
player is selected.

### Added
- **Shared video links (opt-in)** — With *Settings → Privacy → Share video link* enabled, clicking a participant's name opens their video in the selected tab or a new one. Off by default; the full URL including query string and fragment is shared end-to-end encrypted through the existing chat relay, without relay changes.
- **Safe link opening** — Each participant row shows the destination host, and KoalaSync asks before replacing an already selected tab; a link that changed after it was shown is never opened.
- **Link privacy** — Links are shared only while the selected tab shows a detected video and are withdrawn when sharing is turned off, the tab changes or navigates away, or you leave the room. Participants holding the invitation's chat secret exchange links only with each other.
- **Relay compatibility note** — On a relay without encrypted chat, the setting explains that sharing is inactive there.
- **Paste invite links** — Pasting an invite link into the popup's join view fills in room, password, chat key and relay. Only the link's `#` part is read, so links on any domain work, including self-hosted setups when `sync.koalastuff.net` is unreachable. No clipboard permission or extra page access is needed ([#47](https://github.com/Shik3i/KoalaSync/issues/47)).

### Fixed
- **Chat on first selection** — The chat overlay now appears immediately for top-level and embedded players instead of after a reselection or reload.
- **Invite chat after a failed "Create"** — Joining from an invite right after a failed room creation (for example, custom server without URL) keeps the invitation's chat key instead of generating a new one.

### Security
- **Relay dependencies** — Updates engine.io and proxy-addr to clear two published production advisories.
- **Development dependencies** — Updates vitest, addons-linter, sharp, svgo and undici and raises the brace-expansion, fast-uri, js-yaml and postcss overrides to patched releases. The shipped extension is unaffected.

## [v3.2.0] — 2026-09-01

This release makes episode transitions relay-authoritative and safe across mixed
extension and relay versions.

### Changed
- **Reliable next-episode sync** — Quarantines automatic source-swap playback noise, waits up to 120 seconds for every participant to load, and commits playback only after every prepared player confirms execution.
- **Rolling compatibility** — Preserves the released legacy lobby contract for older extensions and relays while keeping new transactions correlated, bounded, and reconnect-safe.

### Fixed
- **Episode transition races** — Handles title/load event reordering, long metadata titles, clock skew, disconnects, execute failures, and deliberate user controls without freezing or prematurely pausing peers.
- **Room-exit target cleanup** — Clears stale selected tabs after manual leaves, inactivity removal, and room closure so reinjection works on the next selection.

## [v3.1.5] — 2026-08-25

This patch fixes room-exit cleanup and excessive popup width.

### Fixed
- **Room exit cleanup** — Fully unhooks the selected tab after manual leaves, inactivity timeouts, and room closures.
- **Popup width** — Prevents dynamic content from stretching the popup on ultrawide displays.

## [v3.1.4] — 2026-08-21

This patch restores player detection on pages that use boxless CSS wrappers,
including Crunchyroll, without adding site-specific matching.

### Fixed
- **Extension: Crunchyroll playback synchronization** — Detects and controls
  Crunchyroll's visible Bitmovin HTML5 player even though the page wraps it in
  a boxless `display: contents` ancestor. The general fix keeps equivalent
  players selectable on other sites while continuing to reject hidden players,
  preloads, ads and background videos.
- **Extension: Player discovery during iframe churn** — Keeps stable nested
  player frames discoverable when rapidly replaced ad frames make Chromium
  reject an aggregate frame sweep, without restoring the `webNavigation`
  permission or injecting globally into unselected tabs.

### Testing
- **Regression coverage** — Adds unit and browser E2E coverage for visible
  players inside `display: contents` wrappers.

---

## [v3.1.3] — 2026-08-18

This release adds generic control for HTML5 players inside nested and cross-origin
frames (such as Google Drive embeds and anime streaming portals like YummyAnime)
without requiring any additional browser permissions. It hardens target selection,
enables instant mirror switching, resolves unhandled injection rejections, and
persists chat visibility across recovery cycles.

### Added
- **Extension: Cross-origin & nested player targeting** — Probes every accessible frame, elects the visible real player from video readiness, source, rendering, playback, controls, size and background-video signals, then injects and routes playback, force sync, heartbeat, and audio processing to that exact frame and document without requiring `webNavigation` permissions.
- **Extension: Embedded-player recovery & learned frame registry** — Remembers discovered frame IDs per tab and re-elects the target when a player frame becomes hidden, loses its video, reloads or is replaced by another frame. Equally ranked frames without visibility evidence are rejected instead of controlling an arbitrary preload or ad.
- **Extension: Instant mirror switching** — Automatically adopts newly active/playing mirror frames in the target tab without delay, and frees vacated frame targets back to discovery.
- **Testing: Cross-origin lifecycle & mirror switching E2E coverage** — 49 Playwright scenarios covering ordered play/pause/seek in multi-level external players, hidden duplicate rejection, CSS visibility switches, selected-frame document reloads, late-inserted videos, anime-style wrapper nesting, and instant mirror switches during playback.

### Fixed
- **Extension: Zero-permission operation** — Completely removes any reliance on `webNavigation`, preserving user trust and store compliance while providing full nested iframe targeting.
- **Extension: Google Drive playback** — Detects Drive's visible `youtube.googleapis.com/embed` player and keeps Drive's top-page title, URL and platform identity in debug output while controlling the embedded video.
- **Extension: External anime players** — Supports same-origin wrappers whose real player is hosted on a different origin, including complex structures with multiple hidden and active mirrors (e.g. YummyAnime).
- **Extension: Unhandled injection timeout on tab closure** — Shields underlying `executeScript` and probe task promises with error containment handlers, preventing unhandled promise rejections when tabs close or navigate mid-injection.
- **Extension: Discovery deadlock prevention** — Bounded polling and monitor installation sentinels ensure player frame rebuilds are discovered without cyclic IPC loops.
- **Extension: Frame-specific message routing & Frame-0 chat isolation** — Sends remote playback commands directly to the elected video subframe while strictly anchoring the chat overlay in top-level Frame 0.
- **Extension: Force Sync in embedded players** — Reads the current time through the background's selected-frame route, so Jump to Me accurately queries the nested player document.
- **Extension: Atomic target switching & selection persistence** — Keeps the previously working target active until the newly selected tab has been injected successfully, preserves user selection across popup close/reopen, and allows selecting tabs prior to video load.
- **Extension: Chat visibility persistence** — Remembers the user's manual open/closed state across popup reopen, content refresh and reconnect cycles.

### Changed
- **Extension: Debug frame context** — Reports the selected frame ID, origin, and resolution while preserving the selected tab's top-level URL and title. Google Drive is identified as Google Drive instead of the embedded YouTube host.

---

## [v3.1.1] — 2026-08-15

A single fix: the popup could get stuck at double width for the rest of a
browsing session.

### Fixed
- **Extension: Popup width in the Room tab** — Opening the Room tab while in a room could stretch the popup to roughly double its width, and it stayed that way after switching back to the other tabs. Every card in the popup now clips horizontally instead of only some of them, the participant list's badges and buttons wrap onto a second line rather than pushing the popup wider, long room IDs wrap instead of being cut off, and the label rows in Sync and Status hold their width with longer translations.

## [v3.1.0] — 2026-08-14

This release teaches KoalaSync to find players that sites hide inside their own
iframes, rebuilds how the right player is chosen when a page offers several, and
turns the Hide-Clutter list into your changes on top of a list that keeps
updating. A browser-level test suite now covers all of it.

### Added
- **Extension: Same-origin frame video detection** — Finds and controls players that live inside a first-party iframe instead of the top document, so sites that wrap their player in their own frame sync without site-specific workarounds. Frame documents are watched for late-loading players and re-scanned after a frame reload; cross-origin frames stay out of reach by design.
- **Extension: Editable Hide-Clutter list** — Adds a validated, deduplicated domain editor in Settings, prefilled with the shipped blacklist, with a defaults reset and per-device persistence in `chrome.storage.local`. The editor groups entries into your own and the shipped defaults, and only your changes are stored, so domains added to the shipped list in later versions still reach you without overriding what you removed or added. Lists saved by an earlier version are migrated automatically.
- **Extension: Independent default audio boost** — Adds a configurable `0–20 dB` output gain in half-decibel steps. The boost works with or without the compressor and applies live to the selected video tab.
- **Testing: Browser E2E smoke suite** — Adds a local Playwright suite (`npm run test:e2e`) that runs the shipped video finder against real fixture pages and drives the packed extension end to end: injection into the target tab, reinjection after navigation, and remote play, pause and seek applied to a player inside a first-party frame. Runs as its own CI job so `npm run verify` stays browser-free.

### Changed
- **Extension: Rebuilt player selection** — Replaces the weighted score with an ordered list of signals, so a video that cannot be the player (no source, not rendered) is never picked just for being large. Rendered size now decides instead of intrinsic resolution, a video that is actually playing wins between equally sized players, silent looping background videos are demoted, and mute state no longer influences the choice at all.

### Fixed
- **Extension: Google Drive tab selection** — A broad parent domain in the Hide-Clutter list no longer hides a host that has its own supported player path, so Drive videos stay selectable while the filter is on. An exact entry for the host itself still filters it.
- **Extension: Debug report frame visibility** — Video counts now include players inside same-origin frames and the report states whether the selected video sits in a frame.

## [v3.0.2] — 2026-07-31

This release adds three focused chat improvements: encrypted quick-reaction emojis,
acknowledged splitting of messages up to 5000 Unicode code points, and true left/right
docking that prevents the selected page content from continuing behind the chat.

### Added
- **Extension: Quick reactions** — Adds six encrypted one-click reactions with a local choice between chat-only display and bounded falling reactions over the video.
- **Extension: Resilient chat activity** — Keeps a bounded per-room browser-session timeline for play, pause, seek, force-sync, join, and leave rows so overlay reinjection no longer loses them.

### Changed
- **Extension: Real dock behavior** — Anchors the collapsed Koala chat launcher to the selected side, reserves a page column in normal and fullscreen layouts, and clips viewport-bound page layers away from the open dock; detached mode remains freely movable.
- **Extension: Koala chat launcher** — Replaces the generic speech-bubble emoji with the KoalaSync extension icon plus a chat marker.
- **Extension: Reliable long chat sends** — Accepts up to 5000 Unicode code points, splits them into at most ten compatible 500-codepoint messages, waits for each relay echo before clearing text, and suppresses chat notifications while the selected video tab is focused.

### Fixed
- **Extension: Strict target-tab lifecycle** — Fully deactivates playback, audio, heartbeat, observer, seek-bridge, and chat code before changing targets, cleans up superseded injections, and limits website-bridge status delivery to the KoalaSync site instead of broadcasting to every open tab.
- **Extension: Tab switching and page restore** — Keeps ordinary tab changes idle and injection-free, makes selecting the same target idempotent, blocks delayed callbacks after teardown, and restores the existing target cleanly after Firefox back/forward-cache suspension.

## [v3.0.1] — 2026-07-26

### Added
- **Extension: Google Drive workaround** — Detects and controls videos opened on `drive.google.com` through the site-specific embedded-player path.
- **Extension: Chat event messages** — Optionally shows timestamped room and playback events in chat while keeping chat-message notifications enabled by default and event notifications disabled by default.

### Fixed
- **Extension: Chat interactions** — Prevents video-player keyboard shortcuts while typing, makes the floating chat draggable, restores left/right docking, updates unread notifications, and keeps chat timestamps visible.
- **Extension: Embedded-player selection** — Avoids selecting a stale hidden media frame when multiple nested frames are temporarily ambiguous.
- **Extension: Popup layout** — Moves the video-selection hint lower and reduces its glow.
- **Website and extension copy** — Corrects malformed translations, separates chat and playback notification labels, removes stale version references and unsupported comparison claims, and accurately documents encrypted live chat and operational logging.

## [v3.0.0] — 2026-07-26

### Added
- **Extension: Optional encrypted room chat** — Rooms now support live-only, end-to-end encrypted text messages. Chat is disabled and hidden by default and can be enabled explicitly in the extension options.
- **Extension: Persistent room chat key** — Every room generates and retains a chat key even while chat is disabled, so chat can be enabled later without creating a new room.
- **Extension: Floating player chat** — When enabled, chat is available from a floating control over the selected player and opens in an overlay without replacing the synchronized video.
- **Extension: Dedicated chat settings** — Chat now has its own settings section for enablement, left/right/free-floating placement, compact/standard/large/custom sizing, and bubble-versus-open startup behavior.

### Security
- **Ciphertext-only relay** — The relay receives and forwards encrypted message payloads without storing chat history or accepting client-supplied plaintext, sender identities, timestamps, or message IDs as authoritative.
- **Backward-compatible rollout** — Versioned `chat-v1` capabilities ensure old non-chat extensions never receive unknown chat events, while current extensions continue to work with older chatless relay versions.

### Changed
- **Build dependencies** — Updated the supported build and validation toolchain and refreshed compatible transitive dependencies.
- **Relay container runtime** — Moved the production container from end-of-life Node.js 20 to Node.js 24 LTS and made production dependency installation deterministic with `npm ci --omit=dev`.

## [v2.6.4] — 2026-07-16

### Changed
- **Extension: Localized store metadata** — Renamed the public extension title to `Watch Party - KoalaSync` and added natural, store-ready descriptions for all 15 supported locales while preserving regional language variants.
- **Extension: Locale-based manifest metadata** — The extension name and description now resolve through Chrome/Firefox `_locales` messages instead of being hardcoded in the manifest.

### Fixed
- **Build: Extension metadata validation** — Extension builds now fail clearly for invalid locale JSON, missing metadata, an incorrect extension title, or store titles and descriptions that exceed their character limits.

## [v2.6.3] — 2026-07-15

### Fixed
- **Extension: Host-access recovery races** — Prevents stale permission grants, reinjection retries, closed tabs, and rapid target changes from reactivating or clearing the wrong video tab.
- **Extension: Cross-browser host patterns** — Uses Firefox-compatible match patterns for local servers while preserving exact Chromium port scopes.
- **Extension: Force-sync target integrity** — Keeps sampled playback time and acknowledgements bound to the selected tab during recovery and target changes.

## [v2.6.2] — 2026-07-15

### Added
- **Website: Site-access recovery guide** — Added an English help page and a localized banner across every landing-page language.

### Fixed
- **Extension: Withheld website access recovery** — Detects browser-withheld host access, shows a localized allow-access action, requests only the selected website origin, and resumes the selected tab after access is granted.
- **Extension: Target-tab reliability** — Hardened permission recovery against rapid tab changes, navigation, closed tabs, service-worker restoration, and stale pending state.
- **Browser compatibility** — Uses Chrome's toolbar access request only when available, with a direct user-gesture permission fallback for Firefox and older Chromium browsers.

---

## [v2.6.1] — 2026-07-15

### Fixed
- **Extension: Episode Lobby peer list** — Peer names in the lobby are now rendered as text instead of markup. A peer could previously put HTML in their username and have it rendered in everyone else's popup, which allowed loading remote images (leaking viewer IP addresses) and spoofing the readiness badges. Scripts were already blocked by the extension's content security policy.

### Changed
- **Release checks: AMO validation** — `npm run verify` now runs Mozilla's `addons-linter` against the built Firefox artifact with `--warnings-as-errors`, and ESLint enforces `no-unsanitized`, so upload-blocking issues surface locally instead of at submission time.

---

## [v2.6.0] — 2026-07-15

### Added
- **Extension: Appearance controls** — Added localized system, light, and dark theme options with an early theme initializer to avoid flashes during popup startup.

### Changed
- **Extension: Popup and settings redesign** — Unified controls, status surfaces, colors, icons, badges, and accessibility behavior; settings are now organized into mutually exclusive accordion groups.

### Fixed
- **Extension: Episode Lobby reliability** — Prevented the lobby from remaining stuck in a loading state and stopped episode transitions from triggering on non-episodic media.
- **Extension: Tab-title normalization** — Notification counters such as `(14)`, `[7]`, and `(99+)` are removed reliably without stripping legitimate large numeric titles.

---

## [v2.5.4] — 2026-07-08

### Changed
- **Extension: Refined clutter blacklist** — Removed `localhost` and cloud storage providers (`drive.google.com`, `dropbox.com`, `onedrive.live.com`, `icloud.com`) from the domains blacklist so that local web development servers and tabs hosting video files in cloud storage are no longer hidden under "Hide Clutter Tabs".

---

## [v2.5.3] — 2026-07-02

### Fixed
- **Extension: Disney+ force sync and seeking** — Fixed force sync on Disney+ failing or jumping to wrong positions. The extension now relies solely on accurate player-API time and fails cleanly when it isn't available yet, instead of falling back to unreliable raw video data.
- **Extension: Force-sync accuracy** — When syncing to the group, peers whose current position isn't known yet (e.g. a Disney+ peer that just loaded) no longer pull the sync target toward the start of the video.
- **Extension: Disney+ Host Control Mode** — Regular Disney+ content is no longer misclassified as a live stream, which had silently disabled the desync dialog and snap-back for guests in host-controlled rooms. YouTube and Twitch live detection is unchanged.
- **Extension: Disney+ episode auto-sync** — Episode transitions and the "waiting for peers" lobby flow now work reliably on Disney+ again.

---

## [v2.5.2] — 2026-07-02

### Added
- **Extension: Privacy title controls** - Advanced users can now disable sending browser tab titles separately from media titles. Media titles can still be sent in full, reduced to detected episode identifiers such as `S01E04`, or hidden entirely. Defaults remain full titles for backwards compatibility.
- **Relay: Cleaner restart handling** — Connected clients are now disconnected explicitly during relay shutdown so reconnects recover more predictably.
- **Relay: Stronger abuse protection** — Rapid room-leave spam is now rate-limited.
- **Extension: Hidden remote seek diagnostics** — KoalaDev can use the hidden Dev tab to simulate remote seeks and inspect precise native/page-API timing while debugging playback integrations.

### Changed
- **Extension: Shared page-API seek bridge** — Netflix and Disney+ now use a common page-level seek bridge so private player APIs can be invoked from the page context while the default HTML5 path stays unchanged.
- **Build: Release build timestamp** — Extension builds now inject a build timestamp into the hidden Dev tab for easier local package verification.

### Fixed
- **Extension: Disney+ precise sync** — Disney+ now reads time and seeks through the real page media-player API, and the temporary DOM timeline/button scraping fallback has been removed.
- **Extension: Netflix seek reliability** — Netflix seeking keeps using the page player API with a safer session lookup path.
- **Extension: Tab-title counter cleanup** — Leading browser notification counters such as `(14)` or `[7]` are removed from shared tab titles and matching logic without changing the existing privacy controls.
- **Extension: Tab navigation reinjection** — Reinjecting the content script after selected-tab navigation now uses the same page-API-aware injection path.

---

## [v2.5.0] — 2026-06-29

### Added
- **Extension + Relay: Host Control Mode** — Room owners can now switch a room between open playback control and host-controlled playback. In host-only mode, guests stay synchronized but their local play, pause, and seek actions are not rebroadcast to the room.
- **Backward-compatible Host Control rollout** — The extension only shows Host Control when the connected relay supports it, so users on older self-hosted servers do not see controls that cannot work yet.
- **Extension: Clear host and guest states** — The popup shows the current control mode, host status, peer roles, and localized guest guidance so participants understand when playback is controlled by the host.
- **Website: FAQ clarification for streaming access** — The landing page and FAQ structured data now state clearly that KoalaSync does not stream, host, share, or bypass access to video content. Every participant watches locally and needs their own access to services such as Netflix.

### Changed
- **Playback sync now follows the room's control setting** — When Host Control is enabled, only the host can drive room-wide playback changes; guests can still watch in sync without accidentally changing playback for everyone.

---

## [v2.4.6] — 2026-06-23

### Fixed
- **Room and settings are no longer stored in `chrome.storage.sync`** — Room ID, password, and username were being resurrected from synced storage on a fresh install (sync survives an uninstall in the user's Google account), which made the extension silently auto-connect to a dead room and appear permanently connected. `getSettings()` and all settings reads are now local-only, and legacy keys are actively purged from sync on install/update/startup. Only `onboardingComplete` and `dismissedHints` remain in sync.
- **No server traffic while alone in a room** — When you are the only peer, heartbeats, force-sync, and episode auto-sync are now fully suppressed (previously the keepAlive heartbeat, force-sync, and episode lobby were still broadcast to an empty room). The solo state is re-evaluated live on every event — never cached — so the instant another peer joins, syncing resumes immediately, including an instant state push so the newcomer sees your current position without waiting for the next heartbeat.

## [v2.4.4] — 2026-06-23

### Changed
- **Server: Event rate limit raised 30 → 50 per 10s**, and all connection/event/health rate-limit thresholds and windows extracted into named constants.
- **Extension: Reconnect backoff tuned and jittered** — capped at ~8 attempts/60s (under the per-IP connection limit) with ±20% jitter to de-synchronize reconnect herds after a server blip.
- **CI: Added a verification workflow** running lint, tests, audits, and builds on every push/PR; the release build now uses `npm ci`.

### Fixed
- **Extension: Offline event-queue flush is now paced** (small batches instead of one synchronous burst) so a reconnect after a long outage no longer trips the server event limit and gets disconnected on rejoin.
- **Extension: Ping liveness tolerates one missed PONG** — a reconnect is forced only after 2 consecutive misses (~20s) instead of a single 5s timeout, avoiding spurious drops under transient load.
- **Extension: `socket.send()` failures are caught and re-queued** instead of losing the event on a disconnect race.

## [v2.4.3] — 2026-06-19

### Added
- **Two new languages: Ukrainian (`uk`) and Chinese (`zh`, Simplified)** — added across the extension (UI strings + Chrome `_locales`) and the website (localized pages, hreflang/Open Graph/schema tags, language selector), bringing the total to 15 languages.

### Changed
- **Play/pause sync coalescing** — The content script now collapses rapid bursts of native play/pause events (source swaps, ABR/quality switches, ad transitions, page teardown) into a single relayed command: the first event is sent instantly and a short 150ms window absorbs the rest. This cuts redundant relay traffic and stops bursts from tripping the server's per-socket event rate limit.

### Fixed
- **zh/uk translation quality** — Corrected systematic machine-translation word-sense errors in the two new locales (e.g. "Play", "Status", "Leave Room", "Clear", "Open", "peers", and audio compressor terms) and translated the remaining English leftovers.
- **Relay logging** — An `EVENT_ACK` aimed at a peer that already left is now logged quietly instead of as a `[SECURITY]` cross-room event, so genuine cross-room attempts stand out in the logs.

## [v2.4.2] — 2026-06-19

### Changed
- **Extension: Optimized uninstall URL registration** — Extracted registration into a reusable, race-condition-protected `initUninstallURL()` helper. It registers the uninstall feedback URL with browser context on both extension installation/update and browser startup to prevent state loss, without storing or sending an installation token.

## [v2.4.1] — 2026-06-19

### Added
- **Extension: Onboarding tour now has a closing step** — The first-run tour ends on a dedicated "You're all set!" card (the `ONBOARDING_5` copy that already existed in all 13 locales but was never shown). The tour no longer stops abruptly on the username step.
- **Extension: One-click invite from the empty peer list** — The "No peers yet" state now shows a **📋 Invite Link** button that copies the invite link to the clipboard, so users can share it without hunting for the field.

### Changed
- **Extension: Cleaner onboarding welcome** — Step 1 is now a centered welcome card instead of spotlighting the logo title. Added a guard so target-less tour steps center cleanly.
- **Website: Mobile comparison table** — The KoalaSync vs Teleparty table stacks into per-feature cards on phones instead of forcing horizontal scrolling; feature descriptions are shown again on mobile.

### Fixed
- **Extension: Onboarding step counter/progress placeholders** — Static `Step 1 of 3` / 33% fallbacks in `popup.html` corrected to match the actual 5-step tour (`Step 1 of 5` / 20%).
- **Website: Mobile navigation restored** — The header hamburger menu was hidden by a `display:none !important` rule, leaving the nav links unreachable on phones. Re-enabled, with spacing kept comfortable down to ~320px.
- **Website: Hero alignment on mobile** — A fixed-width extension mockup forced the hero grid column wider than the container, shifting all hero content off-center (larger left margin than right). The mockup is now responsive (`width:100%/max-width` + `minmax(0,1fr)` grid track).
- **Website: Reveal-animation fallback** — Added a `<noscript>` style fallback and `IntersectionObserver` feature guards so scroll-revealed content can never stay invisible if JavaScript is disabled or unsupported.

## [v2.4.0] — 2026-06-16

### Added
- **Extension: Lazy WebSocket connection** — The extension no longer maintains a permanent WebSocket connection to the relay server. Instead, the connection is established only when actively in a room or when the popup is opened with a saved room configuration. This improves privacy (IP is not exposed while idle), reduces battery/network usage, and prevents the server from tracking online status of inactive users. Automatic reconnect is guaranteed while in a room — zero behavior change during active sync sessions. See `connectIntent` flag in `background.js`.
- **Extension: Episode title regex unification** — `extractEpisodeId()` had inconsistent regex patterns between `background.js` and `content.js`. The content script correctly matched Crunchyroll-style separators (`S01/E01`) while the service worker's stricter pattern (`[\s\-\.]*`) silently rejected them, causing episode lobby sync failures. Now unified to `[^a-zA-Z0-9]*` via shared `episode-utils.js`.
- **Unit tests: `rate-limiter` and `episode-utils`** — 12 test groups for rate-limit functions and 30+ assertions for episode title parsing, covering all 6 separator types (dash, dot, slash, colon, comma, space). Run automatically via `npm run verify`.

### Changed
- **Server: Rate limiter extracted to `rate-limiter.js`** — 6 rate-limit functions, all rate-limit Maps, and cleanup intervals moved from `index.js` (149 lines). `index.js` now imports via facade pattern with re-exports for backward compatibility.
- **Extension: Episode utilities extracted to `episode-utils.js`** — `extractEpisodeId()` and `sameEpisode()` deduplicated from `background.js` and `content.js`. The shared module is imported as an ES module by the service worker and injected into the content script IIFE by the build script.
- **Build: `"type": "module"` in root `package.json`** — All scripts standardized to ESM (`.mjs`) or explicitly CommonJS (`.cjs`). Eliminated Node.js `MODULE_TYPELESS_PACKAGE_JSON` warnings.
- **Build: 4 CJS scripts renamed to `.cjs`** — `build-extension.js`, `test-content-video-finder.js`, `test-locales.js`, `website/build.js`.

### Fixed
- **Server: npm audit resolved** — `ws` package vulnerability (CVE-2024-37890) fixed. Zero vulnerabilities in production dependencies.
- **Pop-up: Connection status flicker fixed** — Removed hardcoded `disconnected` state on every pop-up open. Status now reflects actual background state from the first frame.
- **Pop-up: Join button timeout improved** — No longer blindly re-enables after 15s. Polls connection status and extends window if still connecting.
- **Pop-up: Validation failure state cleanup** — Custom server URL validation errors now properly reset `isProcessingConnection` and `joinBtnTimeout`.
- **Extension: `WEB_JOIN_REQUEST` channel leak fixed** — Missing `sendResponse()` call when already in the target room.
- **Extension: `LEAVE_ROOM` now clears `roomId` from storage** — Prevents phantom auto-reconnect on browser restart after explicit leave.
- **Extension: Reconnect attempt counters reset on leave** — Prevents stale `reconnecting` status display after intentional disconnect.

## [v2.3.2] — 2026-06-16

### Changed
- **Extension: Refined Spanish, Italian, and Portuguese translations**: Complete manual review and improvement of all Spanish (`es`), Italian (`it`), Portuguese — Brazil (`pt-BR`), and Portuguese — Portugal (`pt`) locale files for both the extension UI and the landing website. Thanks to [@Kaia-Alenia](https://github.com/Kaia-Alenia) for the native-quality translations.

### Fixed
- **Extension: Locale typos and corrupted characters fixed**: Repaired a Korean refresh button label (`Refreschi` → `새로고침`), a corrupted Korean connection status string (`연kel` → `연결`), a Korean character contaminating a Japanese string (`의` → `の`), and a Dutch typo (`cmmuniceren` → `communiceren`).
- **Server: Admin token length leak fixed (timing side-channel)**: `isAdminMetricsAuthorized()` returned early when the provided buffer had a different length than the expected token, leaking the token length via response timing. Now `crypto.timingSafeEqual` runs in constant time on every attempt regardless of length match. Reported by [@Kaia-Alenia](https://github.com/Kaia-Alenia).

---

## [v2.3.1] — 2026-06-15

### Fixed
- **Server: Concurrent peer join race condition and teardown error handling**

### Changed
- **Server: Smart unhandled rejection handling (exits after 5/min instead of 1)**
- **Server: Optimized admin health metrics allocation**

---

## [v2.3.0] — 2026-06-14

### Added
- **Extension: New Interactive Onboarding Tour**: A fully redesigned, interactive step-by-step onboarding experience.
- **Extension: Auto-Switch to Sync Tab**: The UI now intelligently switches to the Sync tab when you join a room to guide video selection.
- **Extension: Uninstall URL Integration**: Prepared an uninstall URL setup that works natively across Chrome and Firefox, cleanly attaching browser context for analytics.

### Fixed
- **Extension: Infinite Seek Loop Prevention**: Replaced the fragile time-based seek suppression with an exact target-time verification mechanism, entirely eliminating infinite seek loops on slow buffers.
- **Extension: Zombie Connections Resolved**: Implemented a forced disconnect upon ping timeouts, ensuring the extension reliably auto-reconnects when the WebSocket hangs in a half-open state.
- **Extension: Room Switching Architecture**: Joining a new room while already connected now explicitly severs the old connection first, preventing state cross-contamination. 
- **Extension: Join/Leave Race Conditions**: Added UI locks to prevent users from accidentally sending conflicting connection commands via rapid double-clicking.
- **Extension: Same-Room Invite Bypass**: Clicking an invite link for the room you are currently in no longer triggers a redundant reconnect, instead instantly confirming the join.
- **Extension: Audio settings now propagate immediately to video tabs**: Changes made in the audio options page are now instantly applied to the active video tab. Previously, settings saved to `chrome.storage.local` were not picked up by the background listener, which only watched `chrome.storage.sync`.
- **Extension: Audio compressor now logs enable/disable state and resume failures**: The compressor reports when it is activated or bypassed, and warns if the `AudioContext` cannot be resumed (e.g. browser autoplay policy requires a user gesture on the page first).
- **Extension: Video heartbeat no longer sent when alone in a room**: The full media metadata `PEER_STATUS` is now only emitted when other peers are present. The session keepalive (background heartbeat) continues to run unaffected, preventing the server reaper from disconnecting idle peers.
- **Server: Increased `failedAuthAttempts` eviction threshold from 50k to 200k**: Reduces frequency of expensive batch evictions under high auth-failure volumes, smoothing heap usage.

---

## [v2.2.4] — 2026-06-10

### Fixed
- **Extension: Error notifications now respect `browserNotifications` setting**: Server error events (e.g. "Server is restarting") no longer trigger a browser notification when the user has disabled notifications in the extension settings.
- **Server: Misleading reconnect message corrected**: The graceful shutdown message no longer tells users to manually reconnect — the extension handles this automatically.

---

## [v2.2.3] — 2026-06-10

### Added
- **Artifact Attestations (Supply Chain Security)**: All release artifacts (Docker images, extension ZIPs) are now published with signed [SLSA provenance attestations](https://docs.github.com/en/actions/how-tos/secure-your-work/use-artifact-attestations) via `actions/attest@v4`. Anyone can verify that an artifact was built from this repository using `gh attestation verify`.
- **Admin health: `rateLimits.denied` counters**: New rolling counters track actual rate-limit denials (429 responses), separate from `rateLimits.trackedClients` which reports unique IPs in the tracking window.
- **Docker HEALTHCHECK**: Container health is now checked every 30s via `GET /health`.
- **`npm start` script**: Server can now be started with `npm start`.

### Fixed
- **Server: `activeLobby` no longer silently overwritten**: If a second peer sends `EPISODE_LOBBY` while a lobby is already active, the request is now ignored instead of destroying the first peer's lobby.
- **CORS log sanitization**: Rejected origin headers are sanitized (`\r\n` stripped) to prevent log injection.
- **Extension: pagehide resource leak**: `keepAlivePort`, `lobbyPollTimer`, heartbeats, and `MutationObserver` are now properly cleaned up when a tab is hidden or enters bfcache.
- **Extension: unhandled storage rejections**: `chrome.storage.session.set()` calls in the disconnect handler now have `.catch(() => {})`.
- **`'Pixel'` duplicate in name generator**: Second occurrence replaced with `'Nitro'` for better name diversity.
- **`'opposum'` typo**: Corrected to `'opossum'` in the emoji map and added `'Opossum'` to `USERNAME_NOUNS`.
- **Test reliability**: `test-server-routes.mjs` now sets `ADMIN_METRICS_TOKEN` before importing the server module, fixing standalone test execution.
- **`MAX_PEERS_PER_ROOM` konsistent**: `.env` auf 25 gesetzt (wie `.env.example`).
- **pt-BR.json duplicate removed**: Duplicate `FOOTER_DISCLAIMER` key removed from website locale.

### Changed
- **Admin health: `rateLimitEntries` renamed to `rateLimits.trackedClients`**: The field now accurately describes that it tracks unique clients in the rate-limit window, not denial counts. Update your json_exporter/Grafana config accordingly.
- **README restructured**: Sections reordered by progressive technical depth. New "Supply Chain Security" subsection under "For Developers & Self-Hosters" with verification commands.

---

## [v2.2.2] — 2026-06-09

### Added
- **Chrome Web Store i18n Support**: Added `default_locale: "en"` to manifest and created `_locales/*/messages.json` for all 13 supported languages. This unlocks the language selection dropdown in the Chrome Web Store dashboard, allowing translated store listings (title, description) per locale. The extension's own UI translations (`locales/*.json` + `i18n.js`) remain unchanged.
- **Locale test coverage**: Extended `scripts/test-locales.js` to validate all `_locales/*/messages.json` files (correct format, required keys, no duplicates) and verify `default_locale` is set in the manifest.

### Fixed
- **Copy Logs button alignment**: Removed stray `margin-top: 8px` inherited from `.secondary` class that pushed the button 8px down in the connection status row.

---

## [v2.2.1] — 2026-06-09

### Added
- **Server Ping Display**: Measures round-trip latency to the relay server via application-level ping/pong events. The extension sends `PING { t }` every 15 seconds; the server responds with `PONG { t }`. Round-trip time is calculated client-side and displayed in the Status tab, color-coded (<50ms green, 50–150ms yellow, >150ms red). No ping value is shown when disconnected or if the server does not respond within 5 seconds.
- **Peer Ping Response (Future-Proof)**: The extension can now respond to incoming `PING { t, sender }` events from other peers by sending back `PONG { t, target: sender }`. The relay server forwards `PING` to the target peer and routes `PONG` back to the original sender. Both client and server validate that peers are in the same room before forwarding/routing. Peer-to-peer ping initiation will be activated in a future extension update without requiring a server restart.

---

## [v2.2.0] — 2026-06-08

### Added
- **Web Audio API Compressor**: Built-in audio dynamic range compression with four presets (Recommended, Dynamic Range, Vocal Enhancement, Smooth) and fully customizable sliders (threshold, ratio, knee, attack, release). Uses dry/wet crossfade (40ms linear ramp) to avoid clicks. Configured via the new Audio Options page accessible from the Settings tab.
- **Audio Options Page** (`audio-options.html`): Dedicated settings page with master toggle, compressor preset selector, real-time custom sliders, and equalizer placeholder. Dark theme matching the popup design.
- **Feature Hint System**: Generic `dismissedHints` array in sync storage for announcing new features. First hint highlights the Audio Options entry in Settings. Extensible for future features.

### Changed
- **Support Links**: Static footer badges on the Settings and Status tabs linking to the developer's support page. README and website footer updated with a Support KoalaSync badge.

### Fixed
- **Portuguese (PT) locale**: Removed Italian contamination — "sincronizzazione" → "sincronização", "tempo reale" → "tempo real", "Link di Invito" → "Link de Convite", "Sair della Sala" → "Sair da Sala".
- **Korean locale**: Fixed broken character in `HOWTO_STEP_2_TEXT` (`클rip보드` → `클립보드`).
- **Website COMP_FEAT_6_KOALA**: Normalized from inconsistent "6 Languages" to "13 Languages" across all locale files (en, de, es, fr, pt-BR, ru).
- **Debug report showing wrong logs**: Fixed `logs.slice(-50)` and `history.slice(-20)` in the "Copy Debug Report" feature. Since `addLog()` and `addToHistory()` use `unshift` (inserting entries at index 0), the arrays are ordered newest-first. `slice(-N)` took the N **oldest** entries instead of the N **newest**. Changed to `slice(0, N).reverse()` to correctly include the most recent logs and display them chronologically.

---

## [v2.1.2] — 2026-06-06

### Fixed
- **Episode guard regex**: Fixed `isDifferentEpisode()` not detecting episode changes when the MediaSession title uses `Sxx:Exx` format (colon separator, as used by Jellyfin/Emby). The regex character class `[\s\-\.]` was replaced with `[^a-zA-Z0-9]` to match **any** non-alphanumeric separator between season and episode numbers, preventing play/pause/seek commands from a different episode leaking through and incorrectly manipulating a peer's playback.
- **Per-device storage isolation**: Migrated `username`, `roomId`, `password`, `serverUrl`, and `useCustomServer` from `chrome.storage.sync` (synced across Google account) to `chrome.storage.local` (per-device). This prevents the extension from automatically joining the same room with the same name on multiple devices. Existing user data is migrated silently on first run; all preferences (`filterNoise`, `autoSyncNextEpisode`, etc.) remain synced.

### Changed
- Added one-time migration fallback in `getSettings()` and popup `init()` to copy existing user settings from `storage.sync` to `storage.local` on first launch after the update.

---

## [v2.1.0] — 2026-06-04

### Added
- Added full translation support for 7 new languages to both the browser extension popup settings and landing website: Italian (`it`), Polish (`pl`), Turkish (`tr`), Dutch (`nl`), Japanese (`ja`), Korean (`ko`), and European Portuguese (`pt`).
- Implemented robust, centralized browser system language detection mapping `pt-BR` to Brazilian Portuguese and other `pt` locales (like `pt-PT`) automatically to European Portuguese.
- Added flag emojis to language selector dropdowns in both the extension popup and landing/utility web pages for quicker visual identification.
- Added 181 translation keys parity validation suite checks for the new languages.

### Fixed & Hardened (Extension Audit)
- Guarded all website `localStorage` interactions to prevent initialization/join flow script failures on privacy-hardened or cookie-blocked browser configurations.
- Added robust validation null-guards to `chrome.runtime.onMessage` listeners across all extension scripts (`bridge.js`, `content.js`, `background.js`, `popup.js`) to reject unexpected runtime messages.
- Guarded CustomEvent payload destructuring in `bridge.js` to ensure stability when receiving third-party page events.
- Wrapped `video.currentTime` seeking adjustments during forced sync in content scripts with exception handling to absorb uninitialized video state DOMExceptions.
- Added payload validation guards on incoming Socket.IO events within the background script's event handlers to secure against malformed server updates.
- Prevented noisy browser console exceptions from context invalidation in target tabs by catching promise rejections on extension message dispatches.

### Performance
- Implemented in-memory language dictionary caching in the background script to completely avoid redundant extension package filesystem reads during translations.


---

## [v2.0.8] — 2026-06-03

### Fixed
- Fixed a bug where switching language inside the extension popup overwrote dynamic fields (such as active room ID, connection status, active server details, and video debug info) with default localized placeholder texts.
- Fixed a version reporting mismatch where the copied logs (debug reports) and connection handshake parameters incorrectly reported the hardcoded `1.9.0` version instead of the actual installed manifest version.

---

## [v2.0.7] — 2026-06-03

### Added
- Added a `DEBUG_LOGGING` environment variable to the relay server (defaulting to `"0"` / disabled) to prevent console spam from verbose connection (`CONN`), room activity (`ROOM`, `DEDUPE`), and `CORS` events under load. Critical logs like `SERVER`, `SECURITY`, `AUTH`, and `ERROR` remain enabled at all times.

---

## [v2.0.6] — 2026-06-03

### Performance & Security Hardening
- Optimized failed authentication attempts cache eviction algorithm to $O(1)$ by exploiting Javascript `Map` insertion-order properties. This completely removes the previous array copying and sorting bottleneck, neutralizing a potential main-thread blocking DoS vector under heavy brute-force password traffic.

---

## [v2.0.5] — 2026-06-03

### Security & Hardening
- Hardened extension room idle auto-leave detection to correctly recognize when the target tab's video heartbeat goes stale (e.g., after tab navigation or media closure).
- Exported cleaner graceful shutdown and lifecycle methods (`stopServerForTests`) from the relay server to prevent socket leaks and port-binding conflicts during verify checks.

### Added
- Added a validation step in `test-locales.js` to ensure the supported language list in `extension/i18n.js` is perfectly synchronized with the actual JSON translation files in the locales directory.
- Added a robust route verification test suite (`scripts/test-server-routes.mjs`) covering rate limit throttling, caching headers, and admin metrics access control.

---

## [v2.0.4] — 2026-06-03

### Security & Hardening
- Hardened relay health endpoints against simple flood traffic: `GET /` and `GET /health` are now limited to 10 requests per minute per client IP.
- Added lazy 60-second server-side caching for `GET /`, basic `/health`, and admin `/health` JSON responses to reduce repeated health-check work under noisy polling.
- Added stricter brute-force throttling for invalid admin metrics bearer attempts.
- Added startup warning for short `ADMIN_METRICS_TOKEN` values and documented that production Node ports must stay private behind Caddy or another trusted reverse proxy.
- Lowered the default maximum peers per room to 25.

### Added
- Optional privacy-preserving admin metrics on `/health` when `ADMIN_METRICS_TOKEN` is configured and a valid bearer token is supplied. Metrics are aggregate-only and exclude room IDs, peer IDs, usernames, IP addresses, media titles, passwords, and other user-level data.

### Changed
- Removed `bcryptjs`; temporary room passwords continue to use keyed SHA-256/HMAC hashing as documented.
- Public room discovery is now rate-limited server-side to one refresh every 10 seconds per socket, with the extension refresh button locked for 11 seconds.

### Fixed
- Improved Shadow DOM video detection so real embedded players are not hidden by smaller light-DOM preview or placeholder videos.
- Fixed join-button timeout cleanup after join status responses.

---

## [v2.0.2] — 2026-06-02

### Fixed
- Peer identity spoofing in relay server: client-supplied `peerId` could be used to impersonate other peers in PEER_STATUS events. Server now always stamps `peerId` with the authenticated sender's identity.
- Amazon domain detection: replaced broad `includes('amazon.')` substring check with boundary-safe regex that correctly matches all Amazon storefronts (`amazon.com`, `amazon.de`, `amazon.co.uk`, etc.) while rejecting lookalike domains.

---

## [v2.0.1] — 2026-06-01

### Fixed
- Video detection on Prime Video: `findVideo()` now scores all video elements by size, duration, and mute state instead of picking the first one. Fixes 0×0 placeholder being selected over the actual player.
- History entries in debug report showing `?` instead of action names.
- Prime Video status in compatibility matrix updated to reflect partial support.

### Added
- Multi-video overview table in Copy Debug Report when a page has more than one `<video>` element. Shows resolution, mute state, playback state, readyState, duration, and marks the currently targeted video.

---

## [v2.0.0] — 2026-06-01

### 🌍 Multi-Language Extension (Biggest Feature!)
- **6-Language UI**: The browser extension is now fully translated into **English, German, French, Spanish, Portuguese (Brazilian), and Russian**. Switch languages instantly in Settings without reload.
- **Real-Time i18n**: Every label, button, tooltip, toast notification, empty state, and onboarding guide updates dynamically when the language changes.

### New Features
- **Copy Debug Report (Markdown)**: The *Copy Logs* button in the Status tab now copies a fully formatted Markdown debug report — system info, connection status, video diagnostics, action history, and logs. One click, paste into a GitHub issue, all debugging data ready.
- **Platform Auto-Detection**: The Dev tab now identifies streaming platforms (YouTube, Netflix, Twitch, Prime Video, Disney+, HBO Max, Vimeo, Dailymotion) and displays the detected platform.
- **Enhanced Video Debug Info**: 20+ new fields in the Status tab including network state, buffered ranges, dimensions (with 0×0 warning), media error codes, shadow DOM status, seeking/ended/loop flags, volume, playback speed, and data attributes.
- **No-Video Diagnostic Mode**: When no video is found, the Status tab shows platform, page title, video count, shadow DOM presence, and MediaSession data to help troubleshoot.

### Changed
- **New TwoPointZero Branding**: Updated extension icons (16/32/48/96/128px).
- **Larger Popup Logo**: Extension popup icon increased to 48px.
- **Prime Video Unblocked**: Removed `amazon.` from the tab blacklist so Amazon/Prime Video tabs appear in the video selector.
- **Improved Debug Report**: Full User-Agent string for accurate browser identification, UTC timestamp, connection details including server URL and room info.
- **Smart Disconnect**: Improved disconnect handling when leaving rooms.
- **Human-Readable Room IDs**: Expanded word lists for friendlier room names.
- **Custom Server Support**: WEB_JOIN_REQUEST and join button for custom server invite flows.
- **Reconnection Strategy**: Custom server reconnection improvements.
- **Episode-Aware Sync**: Command sequencing with smarter episode transition detection and echo suppression for smoother series binges.
- **Sync Status Refinements**: YouTube and Twitch sync behavior improved.
- **No External Dependencies**: Extension remains dependency-free with no library overhead.

### Fixed
- Hardcoded strings, missing translation keys, and Service Worker notification race conditions.

---

## Versioning Policy

- **MAJOR** (x.0.0): Breaking protocol changes, architecture rewrites, or major feature milestones.
- **MINOR** (0.x.0): New features, significant enhancements, new translations, or UI redesigns.
- **PATCH** (0.0.x): Bug fixes, minor improvements, and documentation updates. PATCH releases may not receive individual changelog entries if bundled with a MINOR release.
