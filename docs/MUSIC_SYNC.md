# Music Sync

> Status: work packages 0 to 7 are implemented. The relay side is `music_queue`
> and `music_playback` in [PROTOCOL.md](PROTOCOL.md); the extension side is the
> popup's **Music** tab. Still open from package 8: a packed two-peer E2E test
> and an entry in `TESTED_SERVICES.md` after a real session on both services.

Music Sync is a mode of the KoalaSync extension that lets a room listen
to one shared queue across different music services. The first target is
**Apple Music** (`music.apple.com`) and **Spotify** (`open.spotify.com`) web
players on desktop browsers. Every listener plays music through their own
subscription; the relay only coordinates what plays and when.

Goal: everyone hears the same position with at most ~0.3 s offset, which is
enough for listening together during a call, not for speakers in the same room.

## Decisions

| # | Topic | Decision | Reason |
|---|---|---|---|
| 1 | Form | A music mode of the existing extension (Chrome, Firefox, Edge) | Relay, rooms, invites, Host Control and store channels already exist |
| 2 | Apple Music | Drive the `music.apple.com` web player through its own controls | No Apple Developer account; same approach as the Apple TV+ adapter (#51) |
| 3 | Spotify | Drive the `open.spotify.com` web player | No Spotify developer app, so no 5-user development-mode limit |
| 4 | Track matching | Each listener searches their own web player by title, artist and duration (±2 s) | No third-party service, no rate limit, scales with the number of peers |
| 5 | Queue | One shared queue per room: in order, shuffle or Auto-DJ; whole playlists can be added | Product requirement |
| 6 | Permissions | Derived from Host Control (`everyone` / `host-only`) | One mechanism for equal rooms and DJ rooms |
| 7 | Participants | More than two peers and mixed services from day one; desktop only | Matching is per service in the room, not per pair |
| 8 | Transport | Existing relay, new capability `music-v1` | Older extensions are unaffected |

## Room modes

**Equal (`everyone`)**: every peer can add, remove, reorder, play, pause and skip.

**DJ (`host-only`)**: the host and controllers are the DJ. Guests can only
suggest tracks. A suggestion is added to the end of the queue once a DJ approves
it. Only a DJ can reorder, play, pause or skip.

## Track matching

When a track is added, every peer's extension looks it up in its own logged-in
web player by title, artist and duration and reports one of three states to the
room: `found`, `uncertain` or `missing`. On `uncertain` or `missing`, the peer
who added the track is asked right away, not when the track comes up:

- pick another version,
- skip it for that listener, or
- remove it from the queue.

If the adder has left the room, the prompt goes to the host or a DJ instead.

When a peer with a new service joins, their extension checks the existing
queue. Known limits: live and remastered versions can be mismatched, and the
services can change their search pages. A link service such as song.link could
later be used as a second opinion for `uncertain` results.

### How matching is implemented

Matching needs no API key and no link service. `extension/music-match.js` turns
a track into a search query (core title without feat./remaster notes, first
artist), and the listener's own tab searches its web player:

- **Apple Music:** the page's MusicKit catalog search (`mk.api.music`).
- **Spotify:** the tab routes to `open.spotify.com/search/<query>/tracks` and
  reads the result rows (title, artists, duration, track link). This changes
  the page shown in the Spotify tab for a moment and does not touch playback;
  the route replaces the current history entry, so matching does not pile up
  Back entries, but while a whole list is matched the tab keeps cycling through
  search pages.

`scoreCandidates` returns `found` (same core title, matching artist, duration
within 2 s), `uncertain` (close title, matching artist, duration within 10 s)
or `missing`. A track from the listener's own service counts as `found`.
Results are sent to the room as `music_playback` `matches` reports, so every
popup can show who is missing which track, and the person who added it gets a
notification and a Remove/Keep prompt right away.

Whole lists come in without scrolling the player: Spotify links and the open
Spotify page are read from the public embed page
(`open.spotify.com/embed/{track|album|playlist}/<id>`), whose `__NEXT_DATA__`
JSON lists the tracks with title, artists and duration. Apple Music links and
pages are read through the tab's MusicKit catalog (song, album, playlist and
library playlist, up to 500 tracks).

## Web player findings (December 2026)

Checked by hand in desktop Chrome on macOS, signed in to both services, muted,
with "Get Lucky" by Daft Punk. Firefox and Edge have not been exercised yet:

| | Apple Music | Spotify |
|---|---|---|
| Full track | Yes (370 s) | Yes (369.7 s) |
| Control surface | The page's own `MusicKit.getInstance()`: `setQueue`, `play`, `pause`, `seekToTime` | The site's buttons; position by setting `currentTime` on its EME `<video>` element, the UI follows |
| Seek | ~260 ms, lands exactly | Immediate |
| Position | Media element, millisecond resolution | Media element, millisecond resolution |
| End of track | `playbackStateDidChange` (completed) | `ended` on the media element; Spotify autoplay then loads the next track |
| Search | Catalog API through the page's MusicKit instance, including lookup by ISRC | Search page readable without sign-in: title, artists, duration, track link |

Consequences for the plan:

- On Apple Music the adapter calls the page's MusicKit instance instead of
  clicking controls, and matching a Spotify track can use the catalog API.
- Neither page calls `navigator.mediaSession.setPositionState`, so position
  comes from the media element.
- The Spotify adapter must stop Spotify's own autoplay after `ended` unless
  autoplay is the empty-queue source.
- Spotify's player bar links the album, not the track, and its real media
  element is a detached DRM `<video>` (a short looping canvas video sits in the
  DOM). The adapter remembers elements the page calls `play()` on, and knows the
  loaded track by comparing the Media Session title with the track page title.
- Routing Spotify in place (`history.replaceState` plus `popstate`) to
  `/track/<id>` shows the track page and starts the track within about a second,
  without reloading the page. Right after routing, the previous page's heading
  is still shown, so the adapter waits for it to change.
- Spotify's autoplay can start the next track before the Media Session title
  changes, so after `ended` the adapter holds any playback the site starts on its
  own until the next command.
- Apple Music's `setQueue({ startPlaying: false })` leaves `nowPlayingItem`
  empty until the first play, and clears it again at the end, so the adapter
  reads the loaded track from the queue.
- Embedded browsers without Widevine/FairPlay (such as Electron shells) only get
  previews on Apple Music and nothing on Spotify; Music Sync needs a regular
  desktop browser.

## Work packages

0. **Feasibility spike (done, see findings above).** In both web players: start a track
   from a link, pause, seek to a given second, read the position, detect the
   end of the track, and read search results for a title and artist. If this
   fails, revisit the plan before building anything else.
1. **Protocol and relay (done).** Capability `music-v1`. The relay keeps the queue as
   in-memory room state and accepts small operations (add, remove, move,
   suggest, approve). Joining peers receive the queue in chunks of 25 tracks, so
   a long queue never arrives as one large message. Permissions follow the room mode. Cap the queue length.
   Server tests.
2. **Player adapters (done).** Spotify and Apple Music adapters for play, pause, seek,
   position and end-of-track, using the sites' own controls. Keep the sites'
   own shuffle and autoplay off unless they are the empty-queue source.
   `extension/music-players.js` runs in the page (MAIN world) and answers
   commands over `window.postMessage`, one at a time. Checked in Chrome:
   loading a track takes about 1 s on Spotify (about 2 s while another track
   plays, which is paused first) and about 0.3 s on Apple Music, and the end of
   a track is reported once on both.
3. **Track matching (done).** Per-peer search and scoring, the three states, the
   immediate prompt for the person who added the track, and re-checks when a
   peer joins.
4. **Adding tracks (done).** "Add current track", paste a link, and add the
   album or playlist open in the music tab (read from the Spotify embed page or
   the Apple Music catalog, see "How matching is implemented"). Batches of 8 go out at most 2 per second, so they stay
   inside the relay's event budget.
5. **Staying in sync (done).** The DJ's player (the host's in equal rooms) is the
   clock. If that player skips the current track, the first participating peer
   is the clock for that track. The clock reports position with timestamps;
   others seek when they drift more than ~350 ms. On a track change everyone
   waits until all participating peers (those not skipping the track) have
   loaded it and then starts together, as Episode Sync does today.
6. **Popup UI (done).** Queue with per-track matching state, the DJ's suggestion inbox,
   missing-track prompts, and room settings (order, shuffle, Auto-DJ,
   empty-queue behaviour).
7. **Auto-DJ and empty queue (done).** Auto-DJ picks from the tracks added to the room.
   When the queue runs out, music stops, or, as a room setting, the DJ's web
   player autoplay recommendations continue and the other peers match them.
8. **Docs and tests (partly done).** `PROTOCOL.md` and the roadmap are
   updated; relay, matching and sync logic have unit and WebSocket tests,
   including a simulated room with several players. Open: `TESTED_SERVICES.md`
   after a real session, and a packed two-peer E2E test against the local relay
   (already a backlog item).

### How a session runs

`extension/music-sync.js` holds the logic and is driven by
`extension/music-background.js` in the service worker:

1. Each listener picks a `music.apple.com` or `open.spotify.com` tab in the
   Music tab. The background injects the player bridge
   (`music-players.js`, page world) and a small relay (`music-tab.js`).
2. The **leader** (the host) starts a track with `state` `loading`. Every
   listener loads it in their own player, paused, and answers `ready` (or
   `skip` when it is missing for them). When all are ready, or after 10 s, the
   leader sends `state` `playing` at 0 s and everyone starts.
3. The **clock** (the host if they play the track, else the first listener
   that does) sends `tick` every 4 s. Others seek when they are more than 350 ms
   off, at most every 6 s. At the end of a track the clock reports `ended` and
   the leader picks the next one: in order, shuffle, Auto-DJ (never one of the
   last 3), or at the end of the queue stop or follow the DJ's autoplay.
4. A guest's pause or play in their own web player is undone in DJ rooms and
   becomes a room command in equal rooms.

## Later

- A "Start music room" button in KoalaChat calls that sends the KoalaSync invite.
- song.link as a second opinion for uncertain matches.
- Mobile.
