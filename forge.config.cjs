const { createHash } = require('node:crypto')
const { lstatSync, readdirSync, readFileSync, realpathSync } = require('node:fs')
const { join, relative } = require('node:path')

// extraResource bypasses the ASAR ignore filter. Verify the source and the
// actual output independently so replacements during copying fail the build.
const expected = {
  'NotoSansSC-EYES.ttf': '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
  'coverage.txt': 'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a',
  'LICENSE.txt': '8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45',
}

function verifyFonts(root, parts) {
  let directory = root
  for (const part of ['', ...parts, 'fonts']) {
    directory = join(directory, part)
    if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync.native(directory))) {
      throw new Error('Unsafe font directory')
    }
  }
  const names = readdirSync(directory)
  if (names.length !== Object.keys(expected).length) throw new Error('Unexpected font resources')
  for (const [name, sha256] of Object.entries(expected)) {
    const file = join(directory, name)
    const info = lstatSync(file)
    if (!names.includes(name) || !info.isFile() || info.nlink !== 1 || relative(file, realpathSync.native(file)) ||
        createHash('sha256').update(readFileSync(file)).digest('hex') !== sha256) {
      throw new Error('Unsafe font resource: ' + name)
    }
  }
  return directory
}

const fonts = verifyFonts(__dirname, ['assets'])

/** @type {import('@electron-forge/shared-types').ForgeConfig} */
module.exports = {
  hooks: {
    async postPackage(_config, { platform, outputPaths }) {
      if (!outputPaths.length) throw new Error('Missing package output')
      const parts = platform === 'darwin' ? ['EYES.app', 'Contents', 'Resources'] : ['resources']
      for (const root of outputPaths) verifyFonts(root, parts)
    },
  },
  packagerConfig: {
    name: 'EYES',
    executableName: 'EYES',
    appBundleId: 'ai.senn.eyes',
    extraResource: [fonts],
    asar: { unpack: '**/node_modules/{sharp,@img}/**/*' },
    // Packager's default pruner bypasses ignore functions for module roots.
    // The JS graph is bundled, so copy only sharp and its runtime dependencies.
    prune: false,
    ignore(file) {
      if (/(^|\/)(?:\.env[^/]*|\.retake[^/]*|tests?|__tests__)(\/|$)/i.test(file)) return true
      if (/^\/node_modules\/sharp\/(?:src|install)(?:\/|$)/.test(file)) return true
      return ![
        /^$|^\/(?:package\.json|NOTICE|LICENSE|desktop|desktop\/main\.cjs)$/,
        /^\/dist-electron(?:\/(?:main|preload|service)\.cjs)?$/,
        /^\/dist(?:\/(?:index\.html|favicon\.ico|assets(?:\/[\w.-]+\.(?:js|css))?|brand(?:\/[\w-]+\.png)?))?$/,
        /^\/node_modules(?:\/(?:detect-libc|semver|sharp|@img)(?:\/.*)?)?$/,
      ].some(pattern => pattern.test(file))
    },
  },
}
