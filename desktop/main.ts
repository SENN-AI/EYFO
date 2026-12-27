import { exportFolder, exportFile } from './platform/exports';
import { installEditMenu } from './menu';
import { setTimeout as delay } from 'node:timers/promises';
import { connectAuthority } from './session';
import { writeFileSync } from 'node:fs';
import { lstat, mkdir } from 'node:fs/promises';
import { publishOnce } from '../server/eyes/atomic-file';
import { app, BrowserWindow, dialog, ipcMain, shell, screen, session, utilityProcess, type UtilityProcess } from 'electron';
import { desktopPaths, hasIsolatedPath, serviceEnvironment, stopService } from './platform';
import { allowedRoute, projectId, sessionHeader } from '../server/eyes/routes';

let child: UtilityProcess | undefined;
let window: BrowserWindow | undefined;
let stopRotation: (() => void) | undefined;
let quitting = false;
let failed = false;
const selfCheck = app.commandLine.hasSwitch('eyes-self-check');

function quitWithError() {
  failed = true;
  console.error('EYES desktop initialization failed');
  app.quit();
}

app.on('window-all-closed', () => app.quit());
app.on('before-quit', event => {
  if (!child) return;
  event.preventDefault();
  if (quitting) return;
  // Cmd+Q must take the same beforeunload path as clicking the close button.
  // Keep the authority and token rotation live until the window actually closes.
  if (!failed && window && !window.isDestroyed()) return window.close();
  quitting = true;
  stopRotation?.();
  stopService(child);
});
process.on('SIGTERM', () => app.quit());

async function start() {
  const mode = app.commandLine.getSwitchValue('eyes-a22');
  const beta = app.commandLine.getSwitchValue('eyes-a23');
  const isolatedBeta = !selfCheck && app.commandLine.hasSwitch('user-data-dir')
    && /[/\\]eyes-a23-[a-zA-Z0-9]{6}[/\\]run$/.test(app.getPath('userData'))
    && ['pair', 'edit', 'restore'].includes(beta);
  const probe = isolatedBeta ? 'works-' + beta : !selfCheck && app.commandLine.hasSwitch('user-data-dir')
    && /[/\\]eyes-a22-[a-zA-Z0-9]{6}[/\\]run-\d$/.test(app.getPath('userData'))
    && ['cold', 'measure', 'interaction'].includes(mode) ? mode : undefined;
  const paths = desktopPaths(app.getAppPath(), app.getPath('userData'));
  await mkdir(paths.workspace, { recursive: true, mode: 0o700 });
  // GUI executables may have no stderr on Windows. Only fixed self-check
  // stages may leave this process, never renderer data, URLs or exceptions.
  let stage = 'authority';
  function markFailure() {
    if (!selfCheck || !app.commandLine.hasSwitch('user-data-dir')) return;
    try {
      writeFileSync(paths.report + '.failure', stage, { flag: 'wx', mode: 0o600 });
    } catch { /* The original failure must still terminate the test. */ }
  }
  const worker = utilityProcess.fork(paths.service, [], {
    cwd: paths.workspace, serviceName: 'EYES Local Authority', stdio: 'ignore',
    env: serviceEnvironment(paths.workspace),
  });
  child = worker;
  worker.once('exit', code => {
    child = undefined;
    if (!quitting || failed || code !== 0) { markFailure(); app.exit(1); }
    else app.quit();
  });
  const authority = await connectAuthority(worker, paths.workspace, quitWithError, selfCheck);
  stage = 'window';
  stopRotation = authority.stop;
  if (quitting) return authority.stop();
  const { port } = authority;
  const origin = `http://127.0.0.1:${port}`;
  const home = origin + '/';
  const isolated = session.fromPartition('eyes', { cache: false });
  await isolated.setProxy({ mode: 'direct' });
  isolated.setDevicePermissionHandler(() => false);
  isolated.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
  isolated.setPermissionCheckHandler(() => false);
  isolated.on('will-download', event => event.preventDefault());
  window = new BrowserWindow({
    width: 1280, height: 800, minWidth: 640, minHeight: 420, backgroundColor: '#0D0D0F', title: 'EYES',
    webPreferences: {
      session: isolated, preload: paths.preload, nodeIntegration: false, sandbox: true,
      contextIsolation: true, webSecurity: true, devTools: false, webviewTag: false,
      additionalArguments: selfCheck ? ['--eyes-check-channels']
        : probe ? ['--eyes-internal-probe=' + probe] : [],
    },
  });
  const contents = window.webContents;
  installEditMenu(contents);
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', event => event.preventDefault());
  contents.on('will-frame-navigate', event => event.preventDefault());
  contents.on('will-redirect', event => event.preventDefault());
  contents.on('will-attach-webview', event => event.preventDefault());
  const startupReads = new Set([
    '/api/local/package-development', '/api/local/plugin-foundation/settings',
    '/api/local/settings/execution', '/api/local/workflow-authoring',
    '/api/local/package-registry/bootstrap', '/api/local/plugin-foundation/profile',
    '/api/local/plugin-foundation/experience', '/api/local/workspace',
  ]);
  let leaked = false;
  if (selfCheck) isolated.webRequest.onCompleted(details => {
    if (details.statusCode === 200) startupReads.delete(new URL(details.url).pathname);
  });
  isolated.webRequest.onBeforeSendHeaders((details, respond) => {
    const url = new URL(details.url);
    const document = details.resourceType === 'mainFrame' && details.url === home;
    if (authority.containsToken(details.url)) leaked = true;
    if (leaked || quitting || contents.isDestroyed() || details.webContentsId !== contents.id
      || url.origin !== origin || !allowedRoute(details.method, url)
      || (details.initiatorOrigin && details.initiatorOrigin !== origin)
      || (!document && (details.frame !== contents.mainFrame || contents.getURL() !== home))) {
      return respond({ cancel: true });
    }
    const headers = details.requestHeaders;
    for (const [key, value] of Object.entries(headers)) {
      const name = key.toLowerCase();
      if ((name === 'origin' && value !== origin) || (name === 'referer' && !value.startsWith(home))
        || name === sessionHeader || name === 'x-eyes-project') return respond({ cancel: true });
    }
    void authority.credential().then(({ token }) => {
      if (quitting || contents.isDestroyed() || (!document && contents.getURL() !== home)) {
        return respond({ cancel: true });
      }
      headers[sessionHeader] = token;
      headers['x-eyes-project'] = projectId;
      respond({ requestHeaders: headers });
    }, () => respond({ cancel: true }));
  });
  isolated.webRequest.onHeadersReceived((details, respond) => {
    respond({ cancel: details.statusCode >= 300 && details.statusCode < 400 });
  });
  function trusted(event: Electron.IpcMainInvokeEvent) {
    return !quitting && !contents.isDestroyed() && event.sender === contents
      && event.senderFrame === contents.mainFrame && event.senderFrame.url === home;
  }
  let closingWindow = false;
  let awaitingDrafts = false;
  window.on('close', () => { closingWindow = true; });
  contents.on('will-prevent-unload', () => {
    // A blocked reload must never turn into a request to quit the app.
    if (!closingWindow) return;
    closingWindow = false;
    if (awaitingDrafts || quitting) return;
    awaitingDrafts = true;
    contents.send('eyes:flush-drafts');
  });
  ipcMain.handle('eyes:drafts-flushed', (event, ok) => {
    if (!awaitingDrafts || !trusted(event) || !window || typeof ok !== 'boolean') return;
    awaitingDrafts = false;
    // Recheck beforeunload in case another keystroke arrived during the round trip.
    if (ok) return window.close();
    const choice = dialog.showMessageBoxSync(window, {
      type: 'warning', message: '草稿未能写入本机，退出可能丢失修改。',
      buttons: ['返回重试', '仍然退出'], defaultId: 0, cancelId: 0,
    });
    if (choice === 1) window.destroy();
  });
  ipcMain.handle('eyes:reveal', async (event, name) => {
    if (!trusted(event)) throw new Error('Forbidden');
    const file = exportFile(paths.workspace, name);
    if (!(await lstat(exportFolder(paths.workspace))).isDirectory() || !(await lstat(file)).isFile()
      || !trusted(event)) throw new Error('Forbidden');
    shell.showItemInFolder(file);
  });
  ipcMain.handle('eyes:version', event => {
    if (!trusted(event)) throw new Error('Forbidden');
    return app.getVersion();
  });
  if (selfCheck) {
    let rotated = false;
    ipcMain.handleOnce('eyes:await-rotation', async event => {
      if (!trusted(event)) return false;
      // Only compare deadlines acknowledged by the utility. The window
      // must exercise the new session after the original deadline passes.
      stage = 'rotation';
      const { expiresAt } = await authority.credential();
      await delay(Math.max(0, expiresAt - Date.now()) + 10);
      rotated = (await authority.credential()).expiresAt > expiresAt;
      stage = 'reconnect';
      return rotated;
    });
    ipcMain.handleOnce('eyes:checked', async (event, result, failedStep) => {
      if (!trusted(event) || !rotated || !Number.isSafeInteger(result) || result < 4) {
        const checks = ['bridge', 'snapshot', 'image', 'asset', 'thumbnail', 'health', 'text',
          'stream', 'rotate', 'renewed-health', 'renewed-text', 'resubscribe', 'second-image', 'progress'];
        stage = checks.find(name => name === failedStep) ?? 'sequence';
        return quitWithError();
      }
      stage = 'startup-reads';
      // Require the bundled workbench's own startup requests as well as
      // the independent preload checks. Never persist request URLs or headers.
      for (let i = 0; i < 100 && startupReads.size; i++) await delay(50);
      if (leaked) stage = 'url-policy';
      if (startupReads.size || leaked) return quitWithError();
      stage = 'publish';
      const report = Buffer.from(JSON.stringify({
        rotated, ttlMs: authority.ttlMs, streamsReconnected: true, sseSequence: result,
        workbenchReady: true, pid: process.pid, servicePid: worker.pid, port,
        platform: process.platform, arch: process.arch, node: process.versions.node,
        electron: process.versions.electron, isolatedPath: hasIsolatedPath(),
      }));
      if (!(await publishOnce(paths.report, report)).equals(report)) return quitWithError();
      // SIGTERM terminates the process abruptly on Windows. Exercise the same
      // before-quit path as a user quit, only in the isolated self-check.
      if (app.commandLine.hasSwitch('eyes-quit-on-request') && app.commandLine.hasSwitch('user-data-dir')) {
        for (let i = 0; i < 1200 && !quitting; i++) {
          try {
            if ((await lstat(paths.quitRequest)).isFile()) return app.quit();
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return quitWithError();
          }
          await delay(25);
        }
        if (!quitting) quitWithError();
      }
    });
  }
  if (probe) {
    // Only numeric samples leave the isolated world. No arbitrary input,
    // scripts, file names or browser debugging interfaces are accepted.
    let peakKiB = 0;
    const sample = () => {
      const total = app.getAppMetrics().reduce((sum, item) => sum + item.memory.workingSetSize, 0);
      peakKiB = Math.max(peakKiB, total);
    };
    const timer = setInterval(sample, 25);
    ipcMain.handleOnce('eyes:probe-ready', event => {
      if (!trusted(event)) throw new Error('Forbidden');
      sample();
      process.stdout.write('EYES_READY\n');
    });
    if (probe === 'interaction') {
      ipcMain.handleOnce('eyes:probe-focus', async event => {
        if (!trusted(event) || !window) throw new Error('Forbidden');
        window.hide();
        await delay(180);
        window.show();
        window.focus();
      });
      for (const chord of ['V', 'Z', 'Shift+Z', 'A', 'C']) {
        ipcMain.handleOnce('eyes:probe-' + chord, event => {
          if (!trusted(event) || !contents.isFocused()) throw new Error('Forbidden');
          const modifiers: Electron.KeyboardInputEvent['modifiers'] = ['meta'];
          if (chord.includes('+')) modifiers.push('shift');
          for (const type of ['keyDown', 'keyUp'] as const) {
            contents.sendInputEvent({ type, keyCode: chord.slice(-1), modifiers });
          }
        });
      }
    }
    ipcMain.handleOnce('eyes:probe-end', (event, samples) => {
      clearInterval(timer);
      if (!trusted(event) || !Array.isArray(samples) || samples.length > 500 || !samples.every(Number.isFinite)) {
        return quitWithError();
      }
      sample();
      const { size, scaleFactor } = screen.getDisplayMatching(window!.getBounds());
      process.stdout.write('EYES_RESULT ' + JSON.stringify({
        samples, peakKiB, size, scaleFactor, port, servicePid: worker.pid,
      }) + '\n');
      app.quit();
    });
  }
  await window.loadURL(home);
}
app.whenReady().then(start).catch(quitWithError);
