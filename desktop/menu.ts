import { Menu, type WebContents } from 'electron';
import { commands, shortcut, type Command } from '../src/eyes/input';

export function installEditMenu(contents: WebContents) {
  function run(command: Command) {
    if (contents.isDestroyed() || !contents.isFocused()) return;
    if (command === 'copy' || command === 'paste') contents[command]();
    else contents.send('eyes:edit', command);
  }

  Menu.setApplicationMenu(Menu.buildFromTemplate([
    { role: 'appMenu' },
    { label: '编辑', submenu: [
      ...(Object.keys(commands) as Command[]).map(command => ({
        label: commands[command][0], accelerator: 'CmdOrCtrl+' + commands[command][1],
        click: () => run(command),
      })),
      { role: 'cut' },
    ] },
    { role: 'windowMenu' },
  ]));

  // preventDefault suppresses BOTH Chromium's edit action and the menu
  // accelerator. An actual menu click still uses the same single dispatcher.
  contents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown' || input.isComposing) return;
    const command = shortcut(input);
    if (!command || input.meta !== (process.platform === 'darwin')) return;
    event.preventDefault();
    if (!input.isAutoRepeat) run(command);
  });
}
