import { parentAlive } from '../platform';
import { startAuthority } from '../../server/eyes/local-authority-service';

let service: Awaited<ReturnType<typeof startAuthority>> | undefined;
let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  if (!service) process.exit(0);
  setTimeout(() => process.exit(1), 1000).unref();
  service.close(() => process.exit(0));
}

const parent = process.parentPort;
const startup = setTimeout(stop, 1800);
// Electron only guarantees the message event. PID polling also covers SIGKILL.
(parent as NodeJS.EventEmitter).once('close', stop);
parent.once('message', async ({ data }) => {
  try {
    if (data.type !== 'start' || !Number.isSafeInteger(data.pid) || data.pid < 1) process.exit(1);
    clearTimeout(startup);
    const pid = data.pid;
    setInterval(() => { if (!parentAlive(pid)) stop(); }, 200);
    parent.on('message', ({ data }) => {
      if (data.type === 'stop') return stop();
      if (stopping || !service || data.type !== 'rotate') return;
      try {
        const expiresAt = service.rotate(data.token);
        parent.postMessage({ type: 'rotated', expiresAt });
      } catch {
        stop();
      }
    });
    service = await startAuthority(data.workspace, data.token, data.ttlMs);
    parent.postMessage({ type: 'ready', port: service.port, expiresAt: service.expiresAt });
  } catch {
    parent.postMessage({ type: 'startup-failed' });
    process.exit(1);
  }
});
