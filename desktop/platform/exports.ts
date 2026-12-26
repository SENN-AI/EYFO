import { join } from 'node:path';

export const exportFolder = (workspace: string) => join(workspace, 'exports');
export function exportFile(workspace: string, name: unknown) {
  if (typeof name !== 'string' || !/^EYES-[a-f0-9-]{36}\.(?:png|svg)$/.test(name)) throw new Error('Invalid export');
  return join(exportFolder(workspace), name);
}
