import { build } from 'esbuild'

await build({
  entryPoints: {
    main: 'desktop/main.ts',
    preload: 'desktop/preload.cjs',
    service: 'desktop/service/entry.ts',
  },
  outdir: 'dist-electron',
  outExtension: { '.js': '.cjs' },
  platform: 'node',
  target: 'node24',
  format: 'cjs',
  bundle: true,
  define: { 'import.meta.dirname': '__dirname' },
  external: ['electron', 'sharp'],
})
