# KoalaSync Roadmap

> Feature priorities, planned work, backlog, and rejected ideas for KoalaSync.

---

## Status Legend

| Badge | Meaning |
|---|---|
| 🚧 In Progress | Currently being developed |
| 📋 Planned | Prioritized for an upcoming phase |
| 💡 Backlog | Under evaluation, not yet prioritized |
| ❌ Rejected | Declined (with rationale) |
| ✅ Completed | Shipped |

---

## 🚧 In Progress

*Currently being worked on.*

| Feature | Priority | Area |
|---|---|---|
| *(none yet)* | | |

---

## 📋 Planned

*Prioritized for upcoming phases.*

### Music Sync across Apple Music and Spotify

- **Priority:** P2
- **Category:** New Mode / Music
- **Background:** Friends on different music services (Apple Music on macOS, Spotify on Windows) want to listen to one shared queue together. No existing product syncs playback across services.
- **Plan:** A music mode of the extension that drives the `music.apple.com` and `open.spotify.com` web players, with a shared room queue on the relay (capability `music-v1`), per-peer track matching by title, artist and duration, and equal or DJ rooms derived from Host Control. Full plan and work packages: [MUSIC_SYNC.md](MUSIC_SYNC.md).
- **Status:** Planned. Starts with a feasibility spike on both web players.

### Timestamped cues service: drinking games & special moments

- **Priority:** P3
- **Category:** New Service / Watch-Along Events
- **Background:** Builds on the synchronized **Scheduled Start / Countdown** feature (v3.7.0). Viewers want a dedicated way to pair movies and shows with curated timestamp events — both **special real-world clock moments** (e.g., aligning *The Lord of the Rings: The Fellowship of the Ring* so a specific moment like the fireworks hits exactly at midnight on New Year's Eve) and **drinking-game / watch-along cues** (e.g., showing a `CHEERS` KoalaSync in-video toast every time `"Harry"` is spoken in *Harry Potter*).
- **Concept (initial sketch):**
  - Dedicated lightweight service or curated pack catalog containing timestamped event lists (title/edition, timestamp, cue type, message such as `CHEERS`) plus optional anchor-moment presets that feed directly into Scheduled Start (*"hit this timestamp at HH:MM:SS"*).
  - Reuse the existing KoalaSync in-video toast/HUD overlay (`toast-overlay.js`) to display synchronized callouts as playback reaches each timestamp.
  - Keep it opt-in and privacy-first (no mandatory media fingerprinting or tracking; packs can be chosen manually per room or loaded locally).
- **To be fleshed out later:**
  - Service architecture and pack curation/submission workflow (and handling cut/edition offsets such as theatrical vs. extended or intro differences).
  - Room-wide sync behavior (manual start offset calibration, host broadcast vs. local timestamp trigger).
  - Optional spoiler protection, custom cue rules, and alert styling/controls.
- **Status:** Planned (concept stage; detailed specification still to be written).

### Invite link with target URL for auto-redirect

- **Priority:** P2
- **Category:** UX / Ease of Sharing
- **Background:** The invite link currently only contains the room ID. The invited person has to manually open the page. Ideally, the link would include the shared tab's URL so the invitee gets redirected to the right page and the tab is auto-selected (auto-matching via tab title already exists).
- **Known challenges:**
  - Many streaming sites (e.g., Emby, Jellyfin) don't have unique URLs per content — once inside the player, the URL stays the same.
  - Dozens of such edge cases exist; a generic solution is difficult.
  - Would likely need site-specific extractor logic (similar to the existing sync service adapters).
- **Possible approaches:**
  - Fallback: if no unique URL can be determined, only pass the tab title.
  - Site-specific URL extraction for known services.

### Smooth drift correction while playing (tiny offsets via playback rate)

- **Priority:** P1
- **Category:** Sync / Playback Stability
- **Background:** Self-hosted Emby (and other HLS transcodes) regularly produce fragments with ~0.2–0.3 s buffer holes; hls.js jumps over each hole (`bufferSeekOverHole`), so every player's content clock gains a little extra progress at its own pace. With two separate transcode sessions (e.g. Chrome Windows and Chrome macOS both reducing bitrate to HLS 10 Mbps) the two peers slowly drift apart. Since v3.7.1 the extension no longer relays those hole jumps as seeks, and v3.7.3+ ignores incoming ones below the relay threshold — so the drift is no longer corrected continuously. A legacy peer's periodic seeks then yank the fixed peer back ~1 s once the gap passes the threshold (visible back-jump), while two updated peers silently drift apart until the next play/pause/Force Sync.
- **Plan:** Continuous, invisible correction instead of seeking: compare peer positions on the existing 15 s heartbeat (and periodic heartbeats) while both peers are playing; for small offsets (about 0.3–3 s) temporarily nudge `playbackRate` slightly (e.g. 1.02–1.05× faster/slower) until positions match, then restore 1× — no seek, no stutter. Keep real seeks / Force Sync for larger offsets (> 3–5 s), paused states and explicit user seeks. Must reset the nudge on pause, seek, source change, ratechange and teardown; the relay/canonical state must not interpret the temporary rate as a user speed change; feature should be capability-gated so updated peers only drift-correct against peers that report the capability.
- **Status:** Planned after v3.7.5. Prototype and verify locally first (including a stale peer on ≤3.7.5 and a `bufferSeekOverHole` fixture), then release.

---

## 💡 Backlog

*Ideas and feature requests under evaluation.*

### Sticky player selection

- **Priority:** P3
- **Category:** Compatibility / Player Selection
- **Background:** `findVideo()` is stateless and re-ranks on every call, including inside the 150 ms seek poll. On a page whose candidate set changes mid-session (an ad frame appearing, the player briefly losing its source between episodes) the ranking can in principle move to a different element and back.
- **Possible approach:** Keep the attached element while it is still connected, still has a source and is not disqualified, and only switch when another candidate is playing and it is not. Belongs in the attach lifecycle rather than in the ranking.
- **Status:** Deliberately left out of the v3.1.0 ranking rework. No observed flapping; the ordered signals are stable enough that this is prevention, not a fix. Needs its own fixtures for the episode-change case.

### Firefox E2E coverage

- **Priority:** P2
- **Category:** Testing / Release Confidence
- **Background:** The E2E suite drives the Chromium build only. The Firefox artifact is built and checked by `addons-linter` on every run, but no browser flow exercises it, so a Firefox-only regression in injection or frame handling would not be caught.
- **Possible approach:** Playwright can launch Firefox with a temporary add-on; the detection specs are browser-agnostic already and would come along for free.
- **Status:** Backlog. Recorded because the current suite reads as broader coverage than it is.

### Two-peer relay E2E

- **Priority:** P3
- **Category:** Testing / Release Confidence
- **Background:** The extension specs drive injection and `SERVER_COMMAND` directly, without a relay and without a second peer. The actual sync loop between two browsers is only ever verified by hand.
- **Possible approach:** Start the local relay from `server/`, launch two extension contexts, join the same room and assert that a seek on one lands on the other.
- **Status:** Backlog.

### Sync a second video source per room

- **Priority:** P3
- **Category:** Compatibility / Player Selection
- **Background:** Detection picks exactly one `<video>` per tab. Pages that legitimately show two players side by side (a lecture feed plus slides, a multi-camera stream) can only ever sync one of them.
- **Status:** Backlog, no demand yet. Listed so the single-player assumption in the ranking is a recorded decision rather than an accident.

---

## ✅ Completed

### Emby Next Episode support & optional auto-skip

- **Priority:** P2
- **Category:** Compatibility / Episode Transitions
- **Completed:** v3.6.0
- **Outcome:** Detects Emby Web Client strictly via DOM markers (rejecting Jellyfin so self-hosted domains work without URL rules). Clicking Emby's *Next Episode* button quarantines transition events against stray pauses, peers on Emby automatically follow the immediately next episode inside an active lobby, and an opt-in 1-second auto-skip toggle (default off under *Playback & Sync*) triggers the next episode when connected in a room (respecting *Keep Watching*, paused/ended playback, and `host-only` guests). Status and Dev tabs display live Emby detection diagnostics.

### Cross-origin frame video detection and control

- **Priority:** P3
- **Category:** Compatibility / Embedded Players
- **Completed:** v3.1.2
- **Outcome:** The background probes accessible frames, elects the visible HTML5 player without trusting child-frame claims, and routes injection, ordered commands, state, chat, audio and teardown to the selected document. Hidden equal candidates without visibility evidence are rejected. A tab-wide frame sentinel plus subframe-navigation events recover CSS visibility switches, document reloads, lazy video insertion and failed delivery. Google Drive and YummyAnime were manually verified on their live services with v3.1.2 and are also covered by packed-Chromium E2E fixtures. Automated two-peer relay E2E remains tracked separately under Testing / Release Confidence.

---

## ❌ Rejected

*Declined features with rationale — keeps decisions documented so they don't get re-debated.*

| Feature | Reason |
|---|---|
| *(none yet)* | |
