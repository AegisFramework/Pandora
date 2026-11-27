/**
 * Bundle pandora.js / pandora.browser.js with Bun.
 *
 * Replaces the plain `bun build` CLI calls for one reason: Bun's bundler
 * resolves the `development` condition of package export maps unconditionally
 * (regardless of --minify/--production/NODE_ENV), so the published dist was
 * shipping lit-html's development build — dev-mode console warning and slower
 * rendering for every consumer. The resolve plugin below pins every lit-html
 * specifier to the library's production files instead.
 *
 * The browser bundle is an IIFE: it is loaded with a classic `<script>` tag,
 * where unwrapped top-level declarations would all become (minified) globals.
 */
import { resolve } from 'node:path';

import packageJson from '../package.json' with { type: 'json' };

const LIT_HTML_ROOT = resolve(import.meta.dir, '../node_modules/lit-html');

const litHtmlProduction: import('bun').BunPlugin = {
  name: 'lit-html-production',
  setup(build) {
    build.onResolve({ filter: /^lit-html(\/.*)?$/ }, (args) => {
      // 'lit-html' → lit-html.js; 'lit-html/<sub>.js' → <sub>.js — the
      // production files sit at the package root (development/ holds the
      // dev builds the exports map would otherwise pick).
      const subpath = args.path === 'lit-html' ? 'lit-html.js' : args.path.slice('lit-html/'.length);
      return { path: resolve(LIT_HTML_ROOT, subpath) };
    });
  },
};

const bundle = async (entrypoint: string, outputBasename: string, format: 'esm' | 'iife'): Promise<void> => {
  const result = await Bun.build({
    entrypoints: [entrypoint],
    outdir: './dist',
    target: 'browser',
    format,
    minify: true,
    sourcemap: 'linked',
    naming: { entry: `${outputBasename}.[ext]` },
    plugins: [litHtmlProduction],
    define: { __PANDORA_VERSION__: JSON.stringify(packageJson.version) },
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }

    throw new Error(`Bundling ${entrypoint} failed`);
  }
};

await bundle('./src/index.ts', 'pandora', 'esm');
await bundle('./src/browser.ts', 'pandora.browser', 'iife');

// Guard against regressions: the development build announces itself.
for (const bundleName of ['dist/pandora.js', 'dist/pandora.browser.js']) {
  const contents = await Bun.file(bundleName).text();

  if (contents.includes('Lit is in dev mode')) {
    throw new Error(`${bundleName} still contains lit-html's development build`);
  }
}

console.log('Bundled dist/pandora.js and dist/pandora.browser.js with production lit-html');
