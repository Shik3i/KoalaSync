# Repository agent release rules

These rules are mandatory for every automated agent working in this repository.

## Before changing code

- Run `git pull --ff-only` before starting.
- Inspect branch, remote tracking, dirty state, and relevant release workflow.
- Preserve unrelated work and stage only reviewed paths.

## Extension UI & mockup parity

- Whenever you change the visible UI, layout, labels, controls, settings
  groups, or theme tokens of the extension (`extension/popup.html`,
  `extension/popup.js`, `extension/audio-options.html`,
  `extension/audio-options.css`, `extension/chat-overlay.js`, or
  `extension/toast-overlay.js`), you MUST update the corresponding website
  mockups in the same change so they stay 1:1 faithful to the real extension:
  - `website/tutorial.html` (interactive sandbox and collapsible animated FAQ guides)
  - `website/tutorial-sandbox.js` (interactive flows and guide animations)
  - `website/styles/addon-mock.css` and `website/styles/tutorial.css` (layout, controls, theme tokens)
  - `website/template.html` (landing-page demo mockup, when affected)
  - `website/locales/*.json` (matching labels/copy across all 15 locales)
- Always keep both dark and light themes (`html.theme-light`) and
  `prefers-reduced-motion` support working on every mockup.
- Run `node scripts/test-website-locales.mjs`,
  `node scripts/test-website-theme.mjs`, and `node website/build.cjs` after
  updating extension UI or mockups.

## Release verification

- Never treat a host macOS browser run as GitHub Linux parity.
- Run checks proportionate to the changed files. Markdown-only changes do not
  require browser E2E or `release:gate`.
- `npm run release:gate -- MAJOR.MINOR.PATCH [--candidate]` remains available
  when release code itself needs Linux/AMD64 parity validation. It prepares the
  requested version only inside its isolated clone.
- All OCI image references must use the canonical lowercase
  `ghcr.io/shik3i/koalasync`; never construct Docker references from the
  case-preserving `${{ github.repository }}` value. The local gate enforces this.

## Before pushing a release tag

- Fast-forward local `main` and confirm a clean tree at exact `origin/main`.
- Wait for `verify`, `node20`, and `e2e` on that exact `main` commit.
- Do not edit release-version sources manually. The tag workflow owns the
  atomic version update.
- Create an annotated exact SemVer tag such as `v3.1.6`.
- Confirm tag target equals `origin/main`, then push the tag once.
- The workflow must extract the version, update and validate every version
  source, commit `chore(release): update versions to vX.Y.Z [skip ci]`, and push
  that commit directly to `main` before building release outputs.
- Chrome, Firefox, website, and relay outputs must use the exact prepared commit.
- Monitor the complete release workflow. Distinguish tag push, CI, draft assets,
  container publication, attestations, and public GitHub Release status.
- Never call a release complete while any job is pending, failed, or skipped.
- Never reuse, move, or force-push a published tag.
