import { transform } from 'esbuild';
import { defineConfig, type Plugin } from 'vite';

/**
 * Vite 8 transforms TypeScript with Oxc, which can only lower legacy
 * (`experimentalDecorators`) decorators — standard TC39 decorators would
 * reach the browser as-is and fail to parse. This plugin runs esbuild on
 * TypeScript files first, so decorators are lowered (with `context.metadata`
 * support) before Vite's own transform sees them.
 */
const lowerStandardDecorators = (): Plugin => {
  return {
    name: 'lower-standard-decorators',
    enforce: 'pre',
    async transform(code, id) {
      const path = id.split('?')[0];

      if (!/\.[cm]?tsx?$/.test(path) || !code.includes('@')) {
        return null;
      }

      const result = await transform(code, {
        loader: path.endsWith('x') ? 'tsx' : 'ts',
        target: 'es2024',
        sourcefile: path,
        sourcemap: true,
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: false,
            useDefineForClassFields: true,
          },
        },
      });

      return { code: result.code, map: result.map };
    },
  };
};

export default defineConfig({
  plugins: [lowerStandardDecorators()],
});
