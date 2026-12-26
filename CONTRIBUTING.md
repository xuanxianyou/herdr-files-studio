# Contributing

## Development checks

```sh
npm test
npm run bench
herdr-app check mods/files-studio
herdr-app check mods/project-search
herdr-app check mods/files-quick-open
```

Herdr availability checks need a running Herdr Desktop 0.1.21+ installation.
`npm test` covers the pure helpers and requires Node 22+.

## Source layout

- `mods/files-studio/` — the Files view, its rendering helpers, math/PDF/log kits and terminal link handler.
- `mods/project-search/` — the search/replace overlay and its mirrored copy of `search-core.js`.
- `mods/files-quick-open/` — the centered Quick Open dialog and its mirrored copy of `quick-open-core.js`.
- `tests/` — Node tests for pure helpers and process-level search cancellation.
- `scripts/perf-bench.mjs` — a small parser benchmark.

`mods/files-studio/search-core.js` and `mods/files-studio/quick-open-core.js` are the canonical sources. Their copies under `mods/project-search/` and `mods/files-quick-open/` are byte-identical mirrors because a Herdr mod cannot import a sibling mod. Tests enforce this; update both copies together.

## Working notes and privacy

Requirements, reviews, design notes, QA evidence, screenshots from private workspaces, and other working records are intentionally **not** part of this public repository. Keep such material in the separate private repository/notes directory. Do not add personal paths, user names, machine names, internal project names, or personal screenshots to source, tests, README, or commit messages. Use neutral placeholders such as `/home/tester/work` and `build-host` in fixtures.

## Pull requests

Keep changes focused. Add a test when fixing a pure helper or parser bug; include a short note describing user-visible behaviour and known limits. Run the checks above before submitting.
