import { defineConfig } from 'vitest/config';
import base from './vitest.config.js';

// The timing probe and the real worker pool must run without competing
// test files. Keep them in the same Vitest report as the rest of the suite.
const serial = [
  'src/core/analyzer/call-site-profile.test.ts',
  'src/core/analyzer/extraction-pool-threads.test.ts',
];
const { include, exclude = [], ...shared } = base.test!;

export default defineConfig({
  ...base,
  test: {
    ...shared,
    projects: [
      {
        extends: true,
        test: {
          name: 'isolated',
          include: serial,
          exclude,
          fileParallelism: false,
          sequence: { groupOrder: 1 },
        },
      },
      {
        extends: true,
        test: {
          name: 'unit',
          include,
          exclude: [...exclude, ...serial],
          sequence: { groupOrder: 2 },
        },
      },
    ],
  },
});
