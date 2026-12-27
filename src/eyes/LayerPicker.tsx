import { commands, shortcutLabel, type Command } from './input';
import type { Layer, Options, Pair } from './workbench';

export function Shortcuts({ mac }: { mac: boolean }) {
  return <>
    <div className="eyes-key">本地文字模式<kbd>T</kbd></div>
    {(Object.keys(commands) as Command[]).map(key =>
    <div className="eyes-key" key={key}>{commands[key][0]}<kbd>{shortcutLabel(key, mac)}</kbd></div>)}</>;
}

export function LayerPicker({ options, pair, choose, disabled }: {
  options: Options; pair: Pair; choose(layer: Layer, id: string): void; disabled: boolean;
}) {
  return <div className="eyes-layers">{(['reader', 'writer'] as const).map(layer =>
    <section key={layer}>
      <b>{layer === 'reader' ? '理解层' : '执行层'}</b>
      {options[layer].length ? options[layer].map(tool =>
        <button key={tool.id} aria-pressed={pair[layer] === tool.id} disabled={disabled || tool.status === '不可用'}
          onClick={() => choose(layer, tool.id)}>{tool.label}<small>{tool.status}</small></button>)
        : <p>未配置</p>}
    </section>)}</div>;
}
