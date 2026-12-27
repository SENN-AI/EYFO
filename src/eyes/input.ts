export function compositionGuard() {
  let composing = false;
  let ended = -Infinity;
  return {
    start() { composing = true; },
    end(time: number) { composing = false; ended = time; },
    submit(event: Pick<KeyboardEvent, 'key' | 'keyCode' | 'repeat' | 'isComposing' | 'timeStamp'>) {
      // Safari and Chromium can end composition before the Return keydown.
      return event.key === 'Enter' && !composing && !event.isComposing && event.keyCode !== 229
        && !event.repeat && event.timeStamp - ended > 100;
    },
  };
}

export const commands = {
  undo: ['撤销', 'Z'], redo: ['重做', 'Shift+Z'], copy: ['复制', 'C'],
  paste: ['粘贴', 'V'], selectAll: ['全选', 'A'], export: ['导出', 'E'],
} as const;
export type Command = keyof typeof commands;

export function shortcut(input: {
  key: string; meta: boolean; control: boolean; shift: boolean; alt: boolean;
}): Command | undefined {
  if (input.meta === input.control || input.alt) return;
  const chord = (input.shift ? 'Shift+' : '') + input.key.toUpperCase();
  return (Object.keys(commands) as Command[]).find(key => commands[key][1] === chord);
}

export function shortcutLabel(command: Command, mac: boolean) {
  const chord = commands[command][1];
  return mac ? '⌘' + chord.replace('Shift+', '⇧') : 'Ctrl+' + chord;
}
export function keyIntent(event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'key' | 'isComposing' | 'repeat'>, mac: boolean) {
  if (event.isComposing || event.repeat || event.metaKey !== mac) return;
  return shortcut({ key: event.key, meta: event.metaKey, control: event.ctrlKey, shift: event.shiftKey, alt: event.altKey });
}

export function textShortcut(event: Pick<KeyboardEvent, 'key' | 'keyCode' | 'repeat' | 'isComposing' |
  'defaultPrevented' | 'metaKey' | 'ctrlKey' | 'shiftKey' | 'altKey'>) {
  return event.key.toLowerCase() === 't' && !event.defaultPrevented && !event.isComposing &&
    event.keyCode !== 229 && !event.repeat && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
