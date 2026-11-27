# Contributing to Pandora

Thanks for helping. This file explains how the project is laid out, how to run it, and what a change needs before it's merged.

## Set up

You need [Bun](https://bun.sh) (the version in `package.json`'s `packageManager`) and Chrome or Chromium for the tests.

```bash
bun install
bunx cypress install   # Bun doesn't run install scripts, so download Cypress once
```

## Where things are

| Path | What it holds |
|------|---------------|
| `src/Component.ts` | The base class: lifecycle, rendering, listeners |
| `src/ShadowComponent.ts` | The shadow-DOM variant |
| `src/Decorators.ts` | `@Register`, `@State`, `@Attribute`, `@Listen` and the other decorators |
| `src/Registry.ts` | Tags, global state, lifecycle hooks, middleware, the duplicate-copy check |
| `src/RenderState.ts` | Keeping focus and scroll across string renders |
| `src/Util.ts` | `reactive()`, `reactiveFields()`, the metadata symbols and other helpers |
| `src/index.ts` | Everything the package exports; `src/browser.ts` puts it on `window.Pandora` |
| `cypress/component/` | The tests, one file per feature, run in a real browser |
| `test/` | A demo page (`test/index.html`) that the end-to-end test opens |
| `scripts/build-bundles.ts` | Bundles `dist/pandora.js` and `dist/pandora.browser.js` |

`dist/` isn't committed: `bun run build` writes it, and `npm publish` builds it first.

## Commands

```bash
bun run lint            # ESLint over every script, with the house style
bun run lint:fix        # ...and fix what it can
bun run check           # TypeScript, for src and the tests
bun run test            # the component tests, headless
bun run test:e2e        # the demo page, headless (bundles dist/ first, since the page loads it)
bun run test:open       # Cypress's interactive runner
bun run build           # lint, check, bundles, declarations, then the package checks
bun run check:package   # publint and arethetypeswrong on what npm would ship
```

On a machine with Chromium but no Chrome, add `--browser chromium` to the test commands.

## Making a change

- **Tests first.** Add a test to the matching file in `cypress/component/` (or a new file named for the feature) that fails without your change. Every fix and feature comes with one.
- **Style.** The house style comes from [`@aegis-framework/eslint-config`](https://github.com/AegisFramework/eslint-config); `bun run lint:fix` applies almost all of it. Write names in full words, and arrow functions unless a `function` is needed.
- **Imports.** Relative imports end in `.js` (`import Component from './Component.js'`), and types are imported with `import type`. The compiler enforces both, so the published declarations resolve under Node's ESM rules.
- **Public API.** Document every export with TSDoc and an `@example`, and update `README.md`. Additions are welcome; a change that breaks existing code needs a discussion first.
- **Decorators.** Pandora uses standard decorators. Never rely on `experimentalDecorators`.
- **Before you open a pull request:** `bun run build`, `bun run test` and `bun run test:e2e` must pass.

## Releasing

1. Update `version` in `package.json`.
2. `npm publish`. It runs `bun run build` first (lint, type checks, bundles, declarations, publint and arethetypeswrong), then publishes `dist/`, `README.md` and `LICENSE`.
