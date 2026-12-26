const { Buffer } = require('node:buffer')
const { createHash } = require('node:crypto')
const { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, writeFileSync } = require('node:fs')
const { tmpdir } = require('node:os')
const { join, relative } = require('node:path')

const expected = {
  'NotoSansSC-EYES.ttf': '8516a75a9d33624b3307b8a3f633ce4e3fc8a578e90a59040759cbe703e8cda1',
  'coverage.txt': 'fec840d247c17b641217e9d9b3c61c0adc6f5eeb39c313dfb7fc67fa65b6267a',
  'LICENSE.txt': '8eda11e8493c7e646084d9189261ff585501fccfc610395256f66b61ab4c3b45',
}

function checkedDirectory(root, parts) {
  let directory = root
  for (const part of ['', ...parts]) {
    directory = join(directory, part)
    if (!lstatSync(directory).isDirectory() || relative(directory, realpathSync.native(directory))) {
      throw new Error('Unsafe font directory')
    }
  }
  return directory
}

function readFonts(root, parts) {
  const directory = checkedDirectory(root, [...parts, 'fonts'])
  const names = readdirSync(directory)
  if (names.length !== Object.keys(expected).length) throw new Error('Unexpected font resources')
  return Object.entries(expected).map(([name, sha256]) => {
    const file = join(directory, name)
    const info = lstatSync(file, { bigint: true })
    if (!names.includes(name) || !info.isFile() || info.nlink !== 1n || relative(file, realpathSync.native(file))) {
      throw new Error('Unsafe font resource: ' + name)
    }
    const fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
    try {
      const opened = fstatSync(fd, { bigint: true })
      if (!opened.isFile() || opened.nlink !== 1n || opened.dev !== info.dev || opened.ino !== info.ino) {
        throw new Error('Unsafe font resource: ' + name)
      }
      const bytes = name === 'coverage.txt'
        ? Buffer.from(readFileSync(fd, 'utf8').replaceAll('\r\n', '\n')) : readFileSync(fd)
      if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
        throw new Error('Unsafe font resource: ' + name)
      }
      return [name, bytes]
    } finally { closeSync(fd) }
  })
}

// Keep the checked bytes private. The packager must never walk the source
// directory again, even if it was replaced between configuration and staging.
const fonts = readFonts(__dirname, ['assets'])

function resourceParts(platform, app) {
  if (platform === 'darwin') return [app, 'Contents', 'Resources']
  if (platform === 'win32') return ['resources']
  throw new Error('Unsupported package platform')
}

/** @type {import('@electron-forge/shared-types').ForgeConfig} */
module.exports = {
  hooks: {
    // Electron.app is renamed to EYES.app later, before signing.
    async packageAfterExtract(_config, root, _version, platform) {
      const parts = resourceParts(platform, 'Electron.app')
      const resources = checkedDirectory(root, parts)
      mkdirSync(join(resources, 'fonts'))
      for (const [name, bytes] of fonts) {
        const directory = checkedDirectory(root, [...parts, 'fonts'])
        writeFileSync(join(directory, name), bytes, { flag: 'wx' })
      }
    },
    async postPackage(_config, { platform, outputPaths }) {
      if (!outputPaths.length) throw new Error('Missing package output')
      for (const root of outputPaths) readFonts(root, resourceParts(platform, 'EYES.app'))
    },
  },
  packagerConfig: {
    name: 'EYES',
    executableName: 'EYES',
    appBundleId: 'ai.senn.eyes',
    // Start the staging path at the canonical OS temp directory (macOS /var).
    tmpdir: realpathSync.native(tmpdir()),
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
