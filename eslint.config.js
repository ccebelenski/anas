import antfu from '@antfu/eslint-config'

export default antfu({
  typescript: true,
  ignores: [
    '**/dist/**',
    '**/node_modules/**',
    'docs/**',
    // Captured command output — verbatim fixtures, never reformat
    'packages/daemon/src/fixtures/**/*.json',
    'packaging/test/fixtures/**/*.json',
    // Self-heal suite run artifacts pulled back from the node (gitignored, and
    // written by the suite — running it must not turn the lint red)
    'test/self-heal/suite/out/**',
    'tests/integration/fixtures/**',
    'playwright-report/**',
    // PVE web-UI injection scripts: plain ES5 that must match Proxmox's
    // compiled ExtJS bundle (var, function expressions, string concat, 4-space
    // indent, semicolons). These are browser code loaded by pveproxy — the
    // per-view sources in src/ plus the generated anas.js — not part of the
    // Node/Vue codebase, so the repo's TS/modern-JS style rules do not apply.
    'packages/pve-integration/**/*.js',
    // Render harnesses for those same ES5 sources: standalone node scripts
    // whose console output IS the test report (run directly, not via the test
    // runner) — product-code style rules (no-console etc.) do not apply.
    'packages/pve-integration/test/*.harness.mjs',
  ],
  rules: {
    // Node globals are fine — both processes run on Node.js
    'node/prefer-global/buffer': 'off',
    'node/prefer-global/process': 'off',
    // Zod idiom: export const Foo = z.object(...); export type Foo = z.infer<typeof Foo>
    // The value and type namespaces don't conflict in TypeScript
    'ts/no-redeclare': 'off',
    // This repo uses the node:test runner (tsx --test), not vitest —
    // the auto-fix for this rule rewrites imports to a dependency we don't have
    'test/no-import-node-test': 'off',
    // `any` switches the compiler off for whatever it touches: outside text is
    // typed `unknown` and narrowed (ruling 2026-11-23). Tests may build partial
    // fixtures with it.
    'ts/no-explicit-any': 'error',
  },
}, {
  files: ['**/__tests__/**', '**/*.test.ts', '**/*.spec.ts', 'tests/**', 'test/**'],
  rules: {
    'ts/no-explicit-any': 'off',
  },
})
