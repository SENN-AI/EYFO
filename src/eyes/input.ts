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
  paste: ['粘贴', 'V'], selectAll: ['全选', 'A'],
} as const;
export type Command = keyof typeof commands;

export function shortcut(input: {
  key: string; meta: boolean; control: boolean; shift: boolean; alt: boolean;
}): Command | undefined {
  if (input.meta === input.control || input.alt) return;
  const chord = (input.shift ? 'Shift+' : '') + input.key.toUpperCase();
  return (Object.keys(commands) as Command[]).find(key => commands[key][1] === chord);
}
