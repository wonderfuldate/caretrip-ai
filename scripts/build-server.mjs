// 用 esbuild 把服务端打成单个 ESM 文件 dist/server/index.mjs，冒烟脚本打成 dist/server/smoke.mjs。
// 两者用相同的设置；冒烟脚本放在 dist/server/ 下，和服务端一样从所在目录往上找项目根目录（config/models.json）。
import { build } from 'esbuild';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));

/** @type {import('esbuild').BuildOptions} */
const common = {
  absWorkingDir: root,
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  legalComments: 'none',
  // 原生模块不打进包里：sherpa-onnx-node 随发布包单独携带；bufferutil、utf-8-validate 是 ws 的可选依赖
  external: ['sherpa-onnx-node', 'bufferutil', 'utf-8-validate'],
  // 打包进来的 CommonJS 依赖（如 ws）会调用 require，ESM 里需要补上
  banner: {
    js: "import { createRequire as __xiaoxingCreateRequire } from 'node:module';\nconst require = __xiaoxingCreateRequire(import.meta.url);",
  },
  logLevel: 'info',
};

await Promise.all([
  build({ ...common, entryPoints: ['server/index.ts'], outfile: 'dist/server/index.mjs' }),
  build({ ...common, entryPoints: ['scripts/smoke.ts'], outfile: 'dist/server/smoke.mjs' }),
]);
