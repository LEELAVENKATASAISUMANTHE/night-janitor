# tiny-utils (Night Janitor sample target)

A small library with issues planted on purpose so the Night Janitor has something to do:

| Planted issue | Where | Expected outcome |
| --- | --- | --- |
| `==` instead of `===` (eqeqeq) | `src/strings.js`, `src/math.js` | fixed on a branch |
| `var` (no-var) | `src/strings.js` | fixed on a branch |
| `let` never reassigned (prefer-const) | `src/strings.js` | fixed on a branch |
| `average` divides by `length - 1` | `src/math.js` | failing test; fixed with a real model, handed to a human offline |
| Test depends on leftover state | `test/cache.test.js` | flaky test, handed to a human |
| TODO / FIXME comments | `src/*.js` | listed for a human |
| `ms` pinned to an old major | `package.json` | outdated dependency, listed for a human |

`npm run demo:setup` in the Night Janitor repo copies this folder to `.night/sample-target` as a fresh git repo.
