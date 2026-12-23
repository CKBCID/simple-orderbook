import type { Asset } from '../domain/quote'

const glyphs = {
  pad: 'M2 3h4v1h4V3h4v2h1v3h1v5h-3v-1h-2v-2H5v2H3v1H0V8h1V5h1zM3 5v2H2v1h1v1h1V8h2V7H4V5zM10 7v2h2V7zM12 5v2h2V5z',
  pause: 'M3 2h4v12H3zM9 2h4v12H9z',
  play: 'M3 2h2v1h2v1h2v1h2v1h2v1h2v2h-2v1h-2v1H9v1H7v1H5v1H3z',
  jump: 'M7 1h2v2h2v2h2v2h2v2h-3V8h-2V7H9v8H7V7H6v1H4v1H1V7h2V5h2V3h2z',
  sound: 'M1 6h3V5h1V4h1V3h2v10H6v-1H5v-1H4v-1H1zM10 6h1v4h-1zM12 4h2v2h1v4h-1v2h-2v-2h1V6h-1z',
  mute: 'M1 6h3V5h1V4h1V3h2v10H6v-1H5v-1H4v-1H1zM10 6h2v1h1V6h2v2h-1v1h1v2h-2v-1h-1v1h-2V9h1V8h-1z',
  down: 'M2 5H5V7H7V9H9V7H11V5H14V7H12V9H10V11H6V9H4V7H2Z',
  upRight: 'M5 2H14V11H12V6H10V8H8V10H6V12H4V14H2V11H4V9H6V7H8V5H10V4H5Z',
  check: 'M1 7H4V9H6V10H7V9H8V7H10V5H12V3H15V6H13V8H11V10H9V12H7V13H5V12H4V11H2V10H1Z',
  sun: 'M7 0h2v3H7zM7 13h2v3H7zM0 7h3v2H0zM13 7h3v2h-3zM2 2h2v2H2zM12 2h2v2h-2zM2 12h2v2H2zM12 12h2v2h-2zM6 4h4v1h1v1h1v4h-1v1h-1v1H6v-1H5v-1H4V6h1V5h1z',
  moon: 'M6 1h4v2H8v5h2v2h5v2h-2v2h-2v1H5v-1H3v-2H2v-2H1V6h1V4h2V2h2z M12 3h2v2h-2z',
  wallet: 'M1 3h3V2h4V1h5v3h2v2h1v6h-1v3H1v-1H0V4h1zM5 4h6V3H8v1zM2 6v7h11v-2H9V7h4V6zM11 8v2h3V8z',
  settings: 'M1 3h2V2h5v1h7v2H8v2H3V5H1zM5 3v2h1V3zM1 10h7V9h5v1h2v2h-2v2H8v-2H1zM10 10v2h1v-2z',
  external: 'M8 1H15V8H13V5H11V7H9V9H7V11H5V8H7V6H9V4H11V3H8Z M1 3H6V5H3V13H11V10H13V15H1Z',
  copy: 'M2 2h9v2H4v7H2zM6 6h9v9H6zM8 8v5h5V8z',
  back: 'M6 2h2v2H6v2H4v1h11v2H4v1h2v2h2v2H6v-2H4v-2H2V9H1V7h1V6h2V4h2z',
}

const paths = {
  globe:
    'M21.5 12a9.5 9.5 0 1 0-19 0 9.5 9.5 0 1 0 19 0M2.5 12h19M12 2.5a4.4 9.5 0 0 1 0 19 4.4 9.5 0 0 1 0-19',
  arrow: 'M3 12h17m-7-7 7 7-7 7',
  pair: 'm2 10 6-3 6 3v7l-6 3-6-3zM10 8V5l6-3 6 3v7l-6 3-2-1',
  close: 'M6 6l12 12M6 18 18 6',
  right: 'm9 5 7 7-7 7',
  CKB: 'M3 2 8 6v5h8V2l5 4v16l-5-4v-5H8v9l-5-4Z',
  xUDT: 'M12 1 21.5 6.5v11L12 23l-9.5-5.5v-11ZM6 8.5 12 5l6 3.5-6 3.4L6 8.5v7l6 3.5 6-3.5v-7m-6 3.4V19',
}

type IconName = keyof typeof paths | keyof typeof glyphs | 'cell'

export function Icon({ name, className = '' }: { name: IconName; className?: string }) {
  if (name in glyphs) {
    return (
      <svg className={('pixel-icon ' + className).trim()} viewBox="0 0 16 16" aria-hidden="true">
        <path d={glyphs[name as keyof typeof glyphs]} fillRule="evenodd" />
      </svg>
    )
  }
  if (name === 'cell') return <CellIcon className={className} />
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden="true">
      <path d={paths[name as keyof typeof paths]} />
    </svg>
  )
}

export function Coin({ asset }: { asset: Asset }) {
  return <Icon name={asset} className={'coin ' + asset.toLowerCase()} />
}

export function CellIcon({ className = '' }: { className?: string }) {
  return (
    <svg
      className={('pixel-icon cell-block ' + className).trim()}
      width="16"
      height="16"
      viewBox="0 0 16 16"
      aria-hidden="true"
      shapeRendering="crispEdges"
    >
      <path
        fill="currentColor"
        stroke="none"
        d="M6 1h4v1h2v1h2v1h1v8h-2v1h-2v1H9v1H7v-1H5v-1H3v-1H1V4h1V3h2V2h2z"
      />
      <path stroke="none" fill="var(--lime)" d="M6 2h4v1h2v1h1v1h-2v1H9v1H7V6H5V5H3V4h1V3h2z" />
      <path stroke="none" fill="var(--cube-lite)" d="M2 6h2v1h2v1h1v5H6v-1H4v-1H2z" />
      <path stroke="none" fill="var(--cube-green)" d="M14 6h-2v1h-2v1H9v5h1v-1h2v-1h2z" />
    </svg>
  )
}
