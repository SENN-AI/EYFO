// package-archive 0.1.7 uses POSIX roots for esbuild's in-memory build.
// Localize only the host paths in that worker. Its virtual file names and
// output validation stay POSIX. Remove once the vendored SDK supports Windows.
import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { isMainThread } from 'node:worker_threads'

if (process.platform === 'win32' && !isMainThread) {
  const worker = new URL('../node_modules/@retake-tools/package-archive/dist/controlled-builder-worker.js', import.meta.url)
  registerHooks({
    load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (url !== worker.href) return result

      const digest = createHash('sha256').update(result.source).digest('hex')
      if (digest !== '8f09e71e81ab3b1f281e06370921d419edc2aebb20961b44b528eb843c2d271c') {
        throw new Error('Recheck Windows builder paths after package-archive update')
      }
      const source = Buffer.from(result.source).toString('utf8')
        .replace("input.dependencyRoot ?? '/'", "input.dependencyRoot ?? path.resolve('/')")
        .replace("outdir: '/dist'", "outdir: path.resolve('/dist')")
        .replace('normalizedOutputPath(file.path)',
          "normalizedOutputPath(path.relative(path.resolve('/'), file.path).split(path.sep).join('/'))")
      return { ...result, source }
    },
  })
}
