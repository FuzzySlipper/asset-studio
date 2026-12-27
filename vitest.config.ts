import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@asset-studio/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
      '@asset-studio/viewer-core': path.resolve(__dirname, 'packages/viewer-core/src/index.ts'),
      '@asset-studio/viewer-vdtm': path.resolve(__dirname, 'packages/viewer-vdtm/src/index.ts'),
      '@asset-studio/viewer-mesh': path.resolve(__dirname, 'packages/viewer-mesh/src/index.ts'),
      '@asset-studio/viewer-splat': path.resolve(__dirname, 'packages/viewer-splat/src/index.ts'),
      '@asset-studio/viewer-media': path.resolve(__dirname, 'packages/viewer-media/src/index.ts'),
      '@asset-studio/parahuman/light': path.resolve(__dirname, 'packages/parahuman/src/light/index.ts'),
      '@asset-studio/parahuman/cloth': path.resolve(__dirname, 'packages/parahuman/src/cloth/index.ts'),
      '@asset-studio/parahuman/paint': path.resolve(__dirname, 'packages/parahuman/src/paint/index.ts'),
      '@asset-studio/parahuman/relief': path.resolve(__dirname, 'packages/parahuman/src/relief/index.ts'),
      '@asset-studio/parahuman': path.resolve(__dirname, 'packages/parahuman/src/index.ts'),
      '@asset-studio/paracritter/node': path.resolve(__dirname, 'packages/paracritter/src/node.ts'),
      '@asset-studio/paracritter': path.resolve(__dirname, 'packages/paracritter/src/index.ts'),
      '@asset-studio/parabot/node': path.resolve(__dirname, 'packages/parabot/src/node.ts'),
      '@asset-studio/parabot': path.resolve(__dirname, 'packages/parabot/src/index.ts'),
      '@asset-studio/proc-mesh': path.resolve(__dirname, 'packages/proc-mesh/src/index.ts'),
      '@asset-studio/motion/parahuman': path.resolve(__dirname, 'packages/motion/src/parahuman.ts'),
      '@asset-studio/motion': path.resolve(__dirname, 'packages/motion/src/index.ts'),
      '@asset-studio/editors': path.resolve(__dirname, 'packages/editors/src/index.ts'),
      '@asset-studio/editor-data': path.resolve(__dirname, 'packages/editor-data/src/index.ts'),
      '@asset-studio/editor-voxel-kit/models': path.resolve(__dirname, 'packages/editor-voxel-kit/src/models.ts'),
      '@asset-studio/editor-voxel-kit': path.resolve(__dirname, 'packages/editor-voxel-kit/src/index.ts'),
      '@asset-studio/plugin-kit': path.resolve(__dirname, 'packages/plugin-kit/src/index.ts'),
      '@asset-studio/viewer-block': path.resolve(__dirname, 'packages/viewer-block/src/index.ts'),
      '@asset-studio/viewer-atlas': path.resolve(__dirname, 'packages/viewer-atlas/src/index.ts'),
      '@asset-studio/viewer-relief': path.resolve(__dirname, 'packages/viewer-relief/src/index.ts'),
    },
  },
  test: {
    include: [
      'packages/*/test/**/*.test.ts',
      'packages/motion/src/authoring/creature-clip/backends/**/*.test.ts',
    ],
    environment: 'node',
  },
});
