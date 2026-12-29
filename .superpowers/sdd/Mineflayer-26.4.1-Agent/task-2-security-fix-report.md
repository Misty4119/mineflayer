# Task 2 — RC2 security dependency fix report

**Status:** Complete. Clean install, lock/tree verification, audits, and lint passed their requested checks.

## Changes

Added root npm overrides for only the audited, in-range package lines:

- `cross-spawn` 7.1.2
- `brace-expansion` 1.1.21 and 2.1.7
- `fast-uri` 3.1.9
- `semver` 5.7.3, 6.3.2, and 7.8.6

Regenerated the lockfile with `npm install --package-lock-only --ignore-scripts --no-audit --no-fund` (`up to date in 6s`). Lock inspection confirms all copies moved: cross-spawn 1; brace-expansion 1.x 9 and 2.x 1; fast-uri 1; semver 5.x 1, 6.x 4, and 7.x 1.

## Audit counts

Commands: `npm audit --json` and `npm audit --omit=dev --json`.

| Snapshot | Total | Critical | High | Moderate | Low |
| --- | ---: | ---: | ---: | ---: | ---: |
| Before, full | 23 | 1 | 8 | 13 | 1 |
| Before, production | 6 | 0 | 0 | 6 | 0 |
| After lock update, full | 19 | 0 | 7 | 11 | 1 |
| After lock update, production | 5 | 0 | 0 | 5 | 0 |

The captured post-update full audit still reports `@azure/msal-node` (moderate), `adm-zip` (high), `diff` (low), `doctoc` (high), `domutils` (high), `extract-zip` (high), `glob` (moderate), `htmlparser2` (high), `minecraft-protocol` (moderate), `minecraft-wrap` (high), `mineflayer` (moderate self-reference), `minimatch` (moderate), `mocha` (moderate), `prismarine-auth` (moderate), `protodef-yaml` (moderate), `serialize-javascript` (high), `showdown` (moderate), `uuid` (moderate), and `yggdrasil` (moderate). Production retains `@azure/msal-node`, `minecraft-protocol`, `prismarine-auth`, `uuid`, and `yggdrasil`, all moderate.

## Deliberately unchanged findings

- `uuid` 8.x/10.x needs 11.1.1, outside both parent ranges; no major override was applied.
- `adm-zip`'s fixed 0.6.1 is outside `minecraft-wrap`'s `^0.5.5` range.
- `extract-zip` has no patched release in the reviewed chain.
- `doctoc` / `htmlparser2` / `domutils`, `showdown` / `protodef-yaml`, and the Mocha subtree require parent or major-tooling changes; no incompatible overrides were applied.
- No changes were made to authentication, archive extraction, parser, UUID, or Mocha dependencies.

## Validation

`npm ci` exited 0:

```text
added 680 packages, and audited 681 packages in 29s
19 vulnerabilities (1 low, 11 moderate, 7 high)
```

`npm ls cross-spawn brace-expansion fast-uri semver --all` exited 0 and verified the installed versions and every nested copy:

```text
cross-spawn@7.1.2 (3 dependency paths, deduped/overridden)
brace-expansion@1.1.21 (all 9 1.x copies); brace-expansion@2.1.7 (1 copy)
fast-uri@3.1.9 (1 copy)
semver@5.7.3 (1 copy); semver@6.3.2 (4 copies); semver@7.8.6 (1 copy)
```

`npm run lint` exited 0:

```text
> mineflayer@4.39.0 lint
> standard && standard-markdown
```

`git diff --check` passed. No Mineflayer test suite was run; this task requested clean install, tree/audit verification, and lint.

## Lock self-link review follow-up

The review found that `packages["node_modules/mineflayer"].dependencies` in the source lockfile still contained the older registry ranges for seven RC2 local dependencies, while `packages[""].dependencies` and `package.json` already named the sibling worktrees. The self-link dependency map is now synchronized with `package.json` (19 direct dependencies). The portable generator also copies its rewritten root dependency map into both lockfile root and self-link entries, and the verifier rejects either map when it differs from `project/package.json`.

The focused regression test was run test-first: `npm run mocha_test -- test/portableBundleTest.js` reported 5 passing and 1 failing because the verifier accepted a stale self-link map. After the fix it reported 6 passing. `npm run lint` passed, and a Node assertion confirmed both source lock maps exactly match `package.json`.
