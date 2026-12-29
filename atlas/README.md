# knowledge-core: how it works

Mapped at 2026-12-29 from commit fca52d1 by Atlas 1.28.0.

## What this is

6 parts, mostly TypeScript (20 files), CSS (2), JavaScript (2) and Astro (1). Work enters through 5 doors; the busiest is CI, which reaches 3 parts. It publishes to npm. It deploys a site to GitHub Pages. People import @roleos/knowledge-core.

## What changed since 2026-12-08 (2d6416f)

- CI's push trigger now also names `eslint.config.js`, `main` and `package-lock.json`.
- CI now also runs site/astro.config.mjs and site/src/.
- Release (.github/workflows/release.yml) is a new door. It starts when a tag matching `v*` is pushed; or by hand. It runs test/. It builds src/.
- .github/dependabot.yml is now read by test/site-a11y.test.ts.
- .github/workflows/ci.yml is now read by test/site-a11y.test.ts.
- .github/workflows/pages.yml is now read by test/site-a11y.test.ts.
- And 3 more new writers and readers of places.
- 4 files added and 23 changed content, across 5 parts.

## What comes in

1. **CI.** On a pull request; on a push to main touching 12 paths; or by hand. Runs site/astro.config.mjs, site/src/ and test/; builds src/.
2. **Release.** When a tag matching `v*` is pushed; or by hand. Runs test/; builds src/.
3. **Deploy site to GitHub Pages.** On a push to main touching 2 paths; or by hand. Runs site/astro.config.mjs and site/src/.
4. **OpenSSF Scorecard.** On a `branch_protection_rule` event; on a schedule (`41 12 * * 2`), Tuesday at 12:41 UTC; or by hand. Runs no file this map can see.
5. **@roleos/knowledge-core** (the package people import). Loads src/index.ts.

## What happens through CI

1. The workflow runs site/astro.config.mjs and site/src/ in the site and test/ in test; it builds src/ in src.
2. It uploads coverage to Codecov.

## Who reads the results

CI writes nothing this map can see.

## The other doors

**Release** runs test/, builds src/, and publishes to npm (on a run by hand, only with dry_run false).

**Deploy site to GitHub Pages** runs site/astro.config.mjs and site/src/, and deploys the site.

**OpenSSF Scorecard** runs no file this map can see and uploads a SARIF report to code scanning.

**@roleos/knowledge-core** (the package people import) loads src/index.ts.

## What breaks what

- **src** is imported only from tests, by 1 part (test), and sits on the path of 3 doors.
- **the site** is imported by no other part and sits on the path of 2 doors.
- **test** is imported by no other part and sits on the path of 2 doors.

## What tends to change together

No two source files changed together often enough to name.

Window: 180 days; a pair counts from 3 shared commits, since the window holds fewer than 30 qualifying commits.

## What no test touches

Every code part is imported by at least one test.

## Written but never read

No place this map can see is written, so none goes unread.

## Helpers that look duplicated

No two parts export a helper that looks alike.

## Generated, never hand-edited

Nothing in this repository writes to a tracked place this map can see.

## Hand-authored

People write .github/, knowledge/, the repository root and site/. Nothing in this repository writes to them.

## Where to start

.github/workflows/ci.yml → src/index.ts → src/validate.ts → src/types.ts

Read those in order to follow one pull request end to end.

## What this map cannot see

- 13 reads go to a path their caller passes, not to this repository.
- Statistics confidence is low: fewer than 30 qualifying commits in the window, and fewer than 25 source files reach 10 revisions.

Regenerate with `npx --yes @dogfood-lab/atlas map`.
