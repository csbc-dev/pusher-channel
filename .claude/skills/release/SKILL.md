---
name: release
description: Release procedure for the @csbc-dev/pusher-channel npm package. Use this skill when the user asks to release, publish, ship, cut a version, bump the version, or prepare a release. The actual `npm publish` step is performed manually by the user — Claude must not run it.
---

# Release procedure for `@csbc-dev/pusher-channel`

This skill walks the assistant through the steps required to prepare a release of the `@csbc-dev/pusher-channel` package. The assistant prepares everything up to (but **not** including) the publish step. **`npm publish` is run manually by the user.**

---

## Important constraints

- **Never run `npm publish`.** The user performs publishing manually outside Claude. If the user asks Claude to publish, refuse and remind them this is a manual step.
- **Never run `npm version <bump>` without explicit user approval** — it creates a commit and a git tag and is hard to reverse cleanly.
- **Never push tags or commits to origin** without explicit user approval.
- **Do not skip git hooks** (no `--no-verify`, `--no-gpg-sign`, etc.) unless the user explicitly asks for it.
- All preparation must happen on a clean working tree. If the tree is dirty, ask the user how to proceed before continuing.

---

## Preflight checks

Before touching anything, run these in parallel and report the results to the user:

1. `git status` — confirm the working tree is clean and the branch is `main` (or the release branch the user names)
2. `git log --oneline -10` — show what is going into the release
3. Read [package.json](package.json) — note the current `version`
4. `npm run typecheck` — sources and tests
5. `npm run test:coverage` — the unit suite, with its 100% threshold
6. `npm run test:integration` — the real `pusher-js` against the in-process protocol server
7. `npm run build` — `tsc` must succeed and produce `dist/`
8. **Dependency manifest check** — see below

Unlike the Playwright suites of the sibling packages, the integration suite here needs no browser and takes about 30 seconds, so it is part of every preflight. It is the only check of the `pusher-js` behaviour that [src/core/connectionPool.ts](src/core/connectionPool.ts) compensates for. On Windows, start vitest from a path with an upper-case drive letter (see [CLAUDE.md](CLAUDE.md)).

If any check fails, stop and report. Do not attempt fixes unless the user asks.

---

## Dependency manifest check (MANDATORY before publish)

`@csbc-dev/pusher-channel` ships with **no runtime `dependencies`** ([ADR 0001](docs/adr/0001-case-a-and-pusher-js.md), decision 3): only `pusher-js` as an optional peer, and devDependencies. Keep it that way.

- Read [package.json](package.json). If a `dependencies` block has appeared, STOP and surface it: adding one is a design change, not a release step. A value starting with `file:` / `link:` / `portal:` / a relative path / a git reference would also make `npm publish` fail with `EUNSUPPORTEDPROTOCOL`.
- Confirm that `peerDependencies["pusher-js"]` names the major that the integration suite runs (the `devDependencies` version). The pool works around specific `pusher-js` 8 behaviour, listed in the ADR. Widening the range to another major without re-running the suite and re-reading that list is a bug, not a release.

---

## First release

If `npm view @csbc-dev/pusher-channel version` reports `E404`, nothing has been published yet. Release the version already in [package.json](package.json) without bumping it, and continue with "Build verification".

---

## Version bump

Confirm the next version with the user before bumping. Follow semver:

- **patch** — bug fixes only, no API changes
- **minor** — backwards-compatible feature additions
- **major** — breaking changes. **For this package, all of the following count as breaking:**
  - the declarations in [src/wcBindable.ts](src/wcBindable.ts): properties, inputs, commands, and the `pusher-channel:*` event names
  - the `<pusher-channel>` attribute contract (`app-key`, `host`, `port`, `scheme`, `path`, `cluster`, `auth-endpoint`, `identity`, `channel`, `events`, `manual`) and the property-only `authHeaders` / `authorizer`
  - the default tag name in [src/config.ts](src/config.ts)
  - the exports of [src/index.ts](src/index.ts), including its types (`PusherSubscriptionOptions`, `PusherConnectionOptions`, `CsrfHeader`, `ChannelAuthorizer`, `PusherChannelError`, …)
  - the error contract ([SPEC.md](SPEC.md) §6): the `PusherChannelError` shape, the `PUSHER_CHANNEL_*` codes, and which calls throw
  - the authorization request an application server receives (SPEC §7): method, body fields, which CSRF header is sent and when, `credentials`, redirect handling
  - what is part of the connection identity (SPEC §5.1)
  - the `peerDependencies["pusher-js"]` range

> **While the package is in `0.x.y`, map a breaking change to minor and a feature addition or fix to patch.** This is the convention of the upstream `@wc-bindable/*` line and of the sibling packages. Bump major only once the package is at 1.0 or later.

Once the user approves the bump level, update `version` in [package.json](package.json). Prefer editing the field directly rather than running `npm version`, so the user keeps control over commit/tag creation.

---

## Build verification

After the version bump (or for the first release):

1. `npm run build` — fresh `tsc` build from a clean state
2. Sanity-check that `dist/index.js` + `dist/index.d.ts` exist (`main` / `types` and the `.` export). There is no `./server` export.
3. [src/auto/auto.js](src/auto/auto.js) and [src/auto/auto.min.js](src/auto/auto.min.js) are shipped as is, not built by `tsc`. Confirm that both still import `bootstrapPusherChannel` from `../../dist/index.js` and do the same thing.
4. `npm pack --dry-run` — the tarball must hold `dist`, `src/auto`, `README.md`, `SPEC.md`, `docs`, `LICENSE` and `package.json`, and nothing else: no `__tests__/`, `tests/`, `coverage/` or `node_modules/`.

---

## Documentation and changelog

- The Status note at the top of [README.md](README.md) names what was tested: the `pusher-js` version, the servers and the browsers. Update it if the release changes that, and never name a server that was not run.
- If the repository has a changelog, add an entry. If it does not, ask the user whether to start one — do not create `CHANGELOG.md` unsolicited.
- For a release that changes the security surface (SPEC §7: the CSRF header and its origin check, redirect handling, `identity`, what may appear in `error`), say so in the release commit body.

---

## Commit and tag (with user approval)

When the user approves the prepared changes, propose a single commit:

```
chore(release): v<new-version>
```

Then propose creating an annotated tag `v<new-version>`. Run `git commit` and `git tag` only after the user approves. Do **not** push.

---

## Hand-off for manual publish

After the commit and tag are created locally, hand off to the user with a checklist they will run manually:

```
# user runs these manually — Claude does not execute them
git push origin main
git push origin v<new-version>
npm publish --access public
```

(Use `--access public` because `@csbc-dev/pusher-channel` is a scoped package; the user can omit this if their npm config already defaults to public for the scope.)

Remind the user to verify the published version on the npm registry after publishing, and that `import "@csbc-dev/pusher-channel/auto"` resolves from the published tarball.

---

## If something goes wrong after publish

If the user reports a problem after running `npm publish`:

- **Never** suggest `npm unpublish` of a stable version — npm restricts unpublish for packages that have been live more than 72 hours, and even within the window it can break downstream installs.
- Recommend `npm deprecate @csbc-dev/pusher-channel@<bad-version> "<message>"` and then preparing a new patch release through this same skill.
- If the bad version was tagged `latest`, `npm dist-tag` can re-point `latest` at the previous good version — but again, this is run manually by the user.
- For a security regression (a CSRF token sent to another origin, headers carried along a redirect, sockets shared across `identity` values, a response body copied into `error`), advise deprecating at once with a message that tells users to upgrade, and make the patch release the first priority.
