# Music Sync (planned)

> Status: work package 1 (relay queue) is implemented; see `music_queue` in
> [PROTOCOL.md](PROTOCOL.md). Work package 2 (player adapters) is implemented
> in `extension/music-players.js` but not wired into the extension yet.
> Everything else is planned.

Music Sync is a planned mode of the KoalaSync extension that lets a room listen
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

## Web player findings (December 2026)

Checked by hand in desktop Chrome on macOS, signed in to both services, muted,
with "Get Lucky" by Daft Punk:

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
- Routing Spotify in place (`history.pushState` plus `popstate`) to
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
3. **Track matching.** Per-peer search and scoring, the three states, the
   immediate prompt for the person who added the track, and re-checks when a
   peer joins.
4. **Adding tracks.** "Add current track" on a track page, paste a link, and add
   a whole playlist by reading the playlist page (including scrolling through
   lazily loaded rows). Batches of 8 go out at most 2 per second, so they stay
   inside the relay's event budget.
5. **Staying in sync.** The DJ's player (the host's in equal rooms) is the
   clock. If that player skips the current track, the first participating peer
   is the clock for that track. The clock reports position with timestamps;
   others seek when they drift more than ~250 ms. On a track change everyone
   waits until all participating peers (those not skipping the track) have
   loaded it and then starts together, as Episode Sync does today.
6. **Popup UI.** Queue with per-track matching state, the DJ's suggestion inbox,
   missing-track prompts, and room settings (order, shuffle, Auto-DJ,
   empty-queue behaviour).
7. **Auto-DJ and empty queue.** Auto-DJ picks from the tracks added to the room.
   When the queue runs out, music stops, or, as a room setting, the DJ's web
   player autoplay recommendations continue and the other peers match them.
8. **Docs and tests.** Update `PROTOCOL.md`, `TESTED_SERVICES.md` and the
   roadmap, and add a two-peer E2E test against the local relay (already a
   backlog item).

## Later

- A "Start music room" button in KoalaChat calls that sends the KoalaSync invite.
- song.link as a second opinion for uncertain matches.
- Mobile.
