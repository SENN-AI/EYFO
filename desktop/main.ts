import { setTimeout as delay } from 'node:timers/promises';
import { get } from 'node:http';
import { connectAuthority } from './session';
import { mkdir } from 'node:fs/promises';
import { publishOnce } from '../server/eyes/atomic-file';
import { app, BrowserWindow, ipcMain, session, utilityProcess, type UtilityProcess } from 'electron';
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
  quitting = true;
  stopRotation?.();
  stopService(child);
});
process.on('SIGTERM', () => app.quit());

async function start() {
  const paths = desktopPaths(app.getAppPath(), app.getPath('userData'));
  await mkdir(paths.workspace, { recursive: true, mode: 0o700 });
  const worker = utilityProcess.fork(paths.service, [], {
    cwd: paths.workspace, serviceName: 'EYES Local Authority', stdio: 'ignore',
    env: serviceEnvironment(paths.workspace),
  });
  child = worker;
  worker.once('exit', code => {
    child = undefined;
    if (!quitting || failed || code !== 0) app.exit(1);
    else app.quit();
  });
  const authority = await connectAuthority(worker, paths.workspace, quitWithError, selfCheck);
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
    width: 1280, height: 800, title: 'EYES',
    webPreferences: {
      session: isolated, preload: paths.preload, nodeIntegration: false, sandbox: true,
      contextIsolation: true, webSecurity: true, devTools: false, webviewTag: false,
      additionalArguments: selfCheck ? ['--eyes-check-channels'] : [],
    },
  });
  const contents = window.webContents;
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
  ipcMain.handle('eyes:version', event => {
    if (!trusted(event)) throw new Error('Forbidden');
    return app.getVersion();
  });
  if (selfCheck) {
    // Only self-check probes can deliberately replay a retired key. The
    // destination is fixed and node:http never follows redirects.
    function probe(token: string) {
      return new Promise<number | undefined>((resolve, reject) => {
        const request = get(origin + '/api/local/health', {
          headers: { origin, [sessionHeader]: token, 'x-eyes-project': projectId },
          agent: false, signal: AbortSignal.timeout(2000),
        }, response => { response.resume(); resolve(response.statusCode); });
        request.on('error', reject);
      });
    }
    let rotated = false;
    ipcMain.handleOnce('eyes:await-rotation', async event => {
      if (!trusted(event)) return false;
      const old = await authority.credential();
      if (await probe(old.token) !== 200) return false;
      await delay(Math.max(0, old.expiresAt - Date.now()) + 10);
      const next = await authority.credential();
      rotated = next.token !== old.token && await probe(old.token) === 401 && await probe(next.token) === 200;
      return rotated;
    });
    ipcMain.handleOnce('eyes:checked', async (event, result) => {
      if (!trusted(event) || !rotated || !Number.isSafeInteger(result) || result < 4) return quitWithError();
      // Require the bundled workbench's own startup requests as well as
      // the independent preload checks. Never persist request URLs or headers.
      for (let i = 0; i < 100 && startupReads.size; i++) await delay(50);
      if (startupReads.size || leaked) return quitWithError();
      const report = Buffer.from(JSON.stringify({
        rotated, ttlMs: authority.ttlMs, streamsReconnected: true, sseSequence: result,
        workbenchReady: true, pid: process.pid, servicePid: worker.pid, port,
        platform: process.platform, arch: process.arch, node: process.versions.node,
        electron: process.versions.electron, isolatedPath: hasIsolatedPath(),
      }));
      if (!(await publishOnce(paths.report, report)).equals(report)) quitWithError();
    });
  }
  await window.loadURL(home);
}
app.whenReady().then(start).catch(quitWithError);
