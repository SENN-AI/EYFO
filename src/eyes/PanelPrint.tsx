// Small plates for the empty drawers. Real previews replace the print as soon as they exist.
function Ridge() {
  return <g>
    <path d="M0 36Q13 34 21 27C28 21 31 26 39 17S48 8 54 14Q65 26 71 24
      M3 38C17 37 20 27 32 26S44 7 53 16S63 28 68 26
      M10 39Q19 36 24 32C32 26 36 31 44 19S52 24 65 28
      M19 39C30 31 34 36 45 22Q48 18 52 23L59 28
      M26 39Q40 35 47 24L55 29M36 38L47 27L52 30M43 36L48 31"/>
    <path d="M39 42C56 27 59 39 75 22Q82 15 90 21L100 27
      M47 41Q52 37 62 36C76 34 76 14 91 25L100 30
      M54 42Q71 39 78 29T99 34M63 42C83 37 77 21 96 35
      M74 41Q89 29 94 37M83 41L89 38M0 44H36M14 47H62M50 44H100M81 47H93"/>
    <path fill="currentColor" stroke="none" d="M24 24C40 23 42 0 55 15C41 4 42 25 24 24M62 31Q74 27 82 18Q77 27 62 31"/>
  </g>;
}

function Layers() {
  return <>
    <path strokeOpacity=".45" d="M47 56 23 66 86 94 153 65 131 55M50 68 87 85 126 68"/>
    <path strokeOpacity=".78" d="M43 42 23 51 86 79 153 50 133 41M54 56 87 71 125 54"/>
    <path strokeWidth="1.35" d="M23 36 90 8 153 35 86 64Z"/>
    <g transform="matrix(.55 -.23 .65 .28 44 40)" strokeWidth="2"><Ridge/></g>
    <path strokeOpacity=".45" d="M23 37v31M153 36v31M86 65v30" strokeDasharray="1 3"/>
  </>;
}

function Frame() {
  return <>
    <path strokeOpacity=".55" d="M24 29V11H42M134 11H152V29M152 77V95H134M42 95H24V77M12 53H30M146 53H164"/>
    <rect x="35" y="20" width="106" height="66"/>
    <g transform="translate(38 30)"><Ridge/></g>
    <path strokeWidth="1.1" d="M101 38q3 0 5 3q1-4 5-5m4-5 3 2 3-3"/>
  </>;
}

function Proofs({ diagram }: { diagram: boolean }) {
  return <>
    <g transform="rotate(-10 62 52)" opacity={diagram ? .58 : 1}>
      <rect x="32" y="12" width="60" height="78"/>
      <path d="M39 21h26M39 25h15M39 79h41M39 82h22"/>
      <g transform="translate(38 27) scale(.47 .96)"><Ridge/></g>
    </g>
    <g transform="rotate(7 112 54)" color={diagram ? 'var(--ink)' : 'var(--dim)'} stroke="currentColor">
      <rect x="83" y="16" width="60" height="78" fill="var(--surface)"/>
      <path d="M90 24h21M90 28h9M90 85h46M90 88h25"/>
      <g transform="translate(113 55)" strokeWidth=".8">
        <ellipse rx="22" ry="12" transform="rotate(45)"/>
        <ellipse rx="22" ry="12" transform="rotate(-45)"/>
        <circle r="15"/><circle r="6" fill="currentColor"/>
        <path d="M-24 0H24M0-22V22" strokeDasharray="1 3"/>
      </g>
    </g>
  </>;
}

export function PanelPrint({ kind }: { kind: 'layers' | 'assets' | 'poster' | 'infographic' }) {
  return <svg className="eyes-plate" viewBox="0 0 176 106" aria-hidden="true" fill="none"
    stroke="currentColor" strokeLinecap="round" strokeLinejoin="round">
    {kind === 'layers' ? <Layers/> : kind === 'assets' ? <Frame/> : <Proofs diagram={kind === 'infographic'}/>}
  </svg>;
}
