/** @type {import('@electron-forge/shared-types').ForgeConfig} */
module.exports = {
  packagerConfig: {
    name: 'EYES',
    executableName: 'EYES',
    asar: { unpack: '**/node_modules/{sharp,@img}/**/*' },
    // Keep upstream development workspaces and local settings out of the package.
    ignore: [/^\/\.retake(?:-test[^/]*)?(?:\/|$)/, /^\/\.env(?:\.|$)/],
  },
}
