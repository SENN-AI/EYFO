/** @type {import('@electron-forge/shared-types').ForgeConfig} */
module.exports = {
  packagerConfig: {
    name: 'EYES',
    executableName: 'EYES',
    appBundleId: 'ai.senn.eyes',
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
