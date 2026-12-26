const { lstatSync, readdirSync } = require('node:fs')
const { join } = require('node:path')

// extraResource bypasses the ASAR ignore filter. Keep this directory closed to other files.
const fonts = join(__dirname, 'assets', 'fonts')
const expected = ['NotoSansSC-EYES.ttf', 'coverage.txt', 'LICENSE.txt']
if (!lstatSync(fonts).isDirectory() || readdirSync(fonts).length !== expected.length ||
    !expected.every(name => lstatSync(join(fonts, name)).isFile())) {
  throw new Error('Unexpected bundled font resources')
}

/** @type {import('@electron-forge/shared-types').ForgeConfig} */
module.exports = {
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
