import { setTimeout as delay } from 'node:timers/promises';
import { randomBytes } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { app, BrowserWindow, ipcMain, session, utilityProcess, type UtilityProcess } from 'electron';
import { desktopPaths, serviceEnvironment, stopService } from './platform';
import { allowedRoute, projectId, sessionHeader } from '../server/eyes/routes';

let child: UtilityProcess | undefined;
let window: BrowserWindow | undefined;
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
  stopService(child);
});
process.on('SIGTERM', () => app.quit());

async function start() {
  const paths = desktopPaths(app.getAppPath(), app.getPath('userData'));
  await mkdir(paths.workspace, { recursive: true, mode: 0o700 });
  const token = randomBytes(32).toString('hex');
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
  const port = await new Promise<number>((resolve, reject) => {
    const timeout = setTimeout(reject, 12000);
    worker.once('message', data => {
      clearTimeout(timeout);
      if (data.type !== 'ready' || !Number.isInteger(data.port) || data.port < 1 || data.port > 65535) reject();
      else resolve(data.port);
    });
    worker.postMessage({ type: 'start', pid: process.pid, token, workspace: paths.workspace });
  });
  if (quitting) return;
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
    if (details.url.includes(token)) leaked = true;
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
    headers[sessionHeader] = token;
    headers['x-eyes-project'] = projectId;
    respond({ requestHeaders: headers });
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
    ipcMain.handleOnce('eyes:checked', async (event, result) => {
      if (!trusted(event) || result !== true) return quitWithError();
      // Require the bundled workbench's own startup requests as well as
      // the independent preload checks. Never persist request URLs or headers.
      for (let i = 0; i < 100 && startupReads.size; i++) await delay(50);
      if (startupReads.size || leaked) return quitWithError();
      await writeFile(paths.report, JSON.stringify({
        workbenchReady: true, pid: process.pid, servicePid: worker.pid, port,
        platform: process.platform, arch: process.arch, node: process.versions.node,
        electron: process.versions.electron, isolatedPath: process.env.PATH === '/usr/bin:/bin',
      }), { flag: 'wx', mode: 0o600 });
    });
  }
  await window.loadURL(home);
}
app.whenReady().then(start).catch(quitWithError);
