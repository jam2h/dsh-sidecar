# Changelog

## 0.1.2 — 2026-12-01

Documentation only; no code change.

- Ship `CHANGELOG.md` in the package.
- Document how to leave a stuck 0.1.0 install: a plain `add` keeps the version pinned in
  `pnpm-lock.yaml`, so the explicit `@0.1.2` form is required. 0.1.1's README carried the old
  upgrade-less instructions and still told readers not to install by package name, which
  contradicted its own Install section.

## 0.1.1 — 2026-12-01

**Fixes a package-install breakage in 0.1.0.** Anyone who installed from npm got a plugin that
showed as enabled but mounted nothing.

- `cordis.patch.yml` declared `name: 'dsh-sidecar'` (unscoped) while the package installs at
  `node_modules/@jam2h/dsh-sidecar`, so the Host could not resolve it.
- `client.js` registered with `id: 'dsh-sidecar'`. The client module graph is keyed by package
  name, so the factory was never found and no UI was registered.

Both were invisible under a `link:` install, where `node_modules/dsh-sidecar` happened to be a
junction with the old name.

Verified end to end: cleaned profile, `dsh plugin add @jam2h/dsh-sidecar`, restart, composer
trigger present.

`0.1.0` is deprecated on npm.

## 0.1.0 — 2026-12-01

First public release.

- Independent side conversation in the right sidebar, started from a compressed catalog of the
  main thread (head turns, ranked middle, recent turns) instead of a copy of its history.
- `search_tutorial` with five modes — `search` / `read` / `files` / `catalog` / `pull`.
- Incremental catalog refresh (`更新目录`) that appends only the turns added since the last one.
- Carry-back (`带回主对话`) that compresses the last few Q&A pairs into one reference note.
- Narrowed toolset for the side chat: no `write` / `edit` / `subagent`.