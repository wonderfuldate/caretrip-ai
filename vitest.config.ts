import { defineConfig } from 'vitest/config';

// 单元测试和基于属性的测试覆盖前后端共用代码、服务端代码和前端不依赖 DOM 的逻辑（web/src/**/*.test.ts），
// 以及发布脚本里的纯函数（scripts/release.test.mjs）
export default defineConfig({
  test: {
    include: ['shared/**/*.test.ts', 'server/**/*.test.ts', 'web/**/*.test.ts', 'scripts/**/*.test.mjs'],
    environment: 'node',
    testTimeout: 30_000,
  },
});
