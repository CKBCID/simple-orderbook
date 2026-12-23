import { useId } from 'react'
import { sproutBody } from './gardenArt'
import { CellIcon } from './Icon'

const courier = sproutBody(0, 0, 1)

export function CidLandscape() {
  const hills = useId()
  const terrain = useId()
  const pine = useId()
  const flowers = useId()
  return (
    <svg className="cid-landscape" aria-hidden="true" shapeRendering="crispEdges">
      <defs>
        <g id={pine}>
          <path fill="var(--trunk)" d="M-1-5h2v6h-2z" />
          <path
            fill="var(--pine)"
            d="M-1-18h2v2h1v2h1v2H2v1h2v2h1v1H3v1h2v2h1v2H-6v-2h1v-2h2v-1h-2v-1h1v-2h2v-1h-1v-2h1v-2h1z"
          />
          <path
            fill="var(--needles)"
            d="M-1-18h2v2H0v2h-1v2h-2v-2h1v-2h1zM-2-11h2v1h-1v1h-1v1h-3v-1h1v-2zM-3-7h2v2h-1v1h-2v1h-2v-2h1v-2z"
          />
        </g>
        <g id={flowers}>
          <path fill="var(--pine)" d="M0-5h1v3h2v-1h1v2H1v1H0v-3h-2v-1h2zM8-3h1v3H8v-1H6v-1h2z" />
          <path fill="#ff9860" d="M0-8h1v1h1v2H1v1H0v-1h-2v-2h2z" />
          <path fill="#ffee73" d="M-1-7h2v2h-2zM7-5h3v2H7z" />
        </g>
        <pattern id={hills} patternUnits="userSpaceOnUse" width="832" height="56">
          <g transform="scale(2)">
            <path
              fill="#a2e2af"
              d="M48 1h1v1h1v1h-1v1h-1V3h-1V2h1zM118 5h1v1h-1zM162 2h1v1h1v1h-1v1h-1V4h-1V3h1zM245 2h1v1h-1zM343 6h1v1h1v1h-1v1h-1V8h-1V7h1z"
            />
            <path
              fill="#67a882"
              d="M76 8h1v1h-1zM102 2h1v1h-1zM136 9h1v1h-1zM276 7h1v1h-1zM314 1h1v1h-1zM381 3h1v1h-1z"
            />
            <path
              fill="var(--far)"
              d="M0 16h18v-2h10v-2h14v-2h26v2h14v2h12v2h18v2h41v-2h9v-2h8v-2h12v-2h14V8h22v2h17v2h8v2h12v2h12v2h43v-2h13v-2h11v-2h23v2h18v2h41v12H0z"
            />
          </g>
        </pattern>
        <pattern id={terrain} patternUnits="userSpaceOnUse" width="832" height="56">
          <g transform="scale(2)">
            <path
              fill="var(--near)"
              d="M0 17h19v1h9v2h61v-2h13v-2h12v-1h23v2h17v2h34v2h36v-2h20v-2h12v-1h18v1h20v2h32v1h44v-2h18v-2h28v12H0z"
            />
            <use href={'#' + pine} transform="translate(17 23) scale(.75)" />
            <use href={'#' + pine} transform="translate(26 23) scale(1.12)" />
            <use href={'#' + pine} transform="translate(37 23) scale(.6)" />
            <use href={'#' + pine} transform="translate(193 23) scale(.6)" />
            <use href={'#' + pine} transform="translate(201 23) scale(.85)" />
            <use href={'#' + flowers} x="59" y="23" />
            <use href={'#' + flowers} x="226" y="23" />
            <use href={'#' + flowers} x="370" y="23" />
            <path
              fill="var(--needles)"
              d="M4 22h3v-2h2v1h2v2H4zM106 21h3v-2h2v3h4v1h-9zM177 22h5v-2h2v3h-7zM253 22h3v-2h3v2h2v1h-8zM348 20h2v2h3v1h-5zM398 21h3v-2h2v4h-5z"
            />
            <path fill="var(--lawn)" d="M0 23h416v5H0z" />
            <path
              fill="var(--pine)"
              d="M0 26h31v-1h6v1h59v-1h7v1h69v1h28v-1h69v-1h8v1h56v-1h8v1h75v2H0z"
            />
            <path
              fill="var(--near)"
              d="M40 24h7v1h-7zM65 25h4v1h-4zM132 24h8v1h-8zM227 24h11v1h-11zM311 24h6v1h-6zM382 25h9v1h-9z"
            />
          </g>
        </pattern>
      </defs>
      {/* Each layer travels one full tile while the edges of the window stay fixed. */}
      <g className="cid-terrain">
        <rect className="cid-hills" height="56" fill={'url(#' + hills + ')'} />
        <rect className="cid-trail" height="56" fill={'url(#' + terrain + ')'} />
      </g>
      <svg
        x="50%"
        y="50%"
        width="84"
        height="48"
        transform="translate(-42 -26)"
        viewBox="0 0 42 24"
        className="cid-courier"
      >
        <path fill="#0a342a" opacity=".54" d="M3 22h14v1H3zM24 22h13v1H24z" />
        <path className="cid-dust" fill="#c8e99a" d="M2 20h2v1H2zM0 19h1v1H0zM21 21h2v1h-2z" />
        <g transform="translate(22 3)">
          <g className="cid-sprout">
            <g className="cid-stride">
              {courier}
              <path fill="#b7f64e" d="M0 11h3v2H0z" />
            </g>
            <path className="cid-foot" fill="#082b20" d="M4 16h2v2h1v1H4z" />
            <path className="cid-foot cid-front" fill="#082b20" d="M10 16h2v2h1v1h-3z" />
          </g>
        </g>
        <g transform="translate(2 1)">
          <g className="cid-load">
            <CellIcon />
          </g>
        </g>
        <path fill="#754926" d="M2 15h15v-1h3v-1h3v2h-3v1h-2v3H2z" />
        <path fill="#e8a459" d="M3 16h14v2H3z" />
        <path fill="#082b20" d="M4 19h4v3H4zM12 19h4v3h-4z" />
        <path className="cid-wheels" fill="#e8b767" d="M5 20h2v1H5zM13 20h2v1h-2z" />
        <path className="cid-spark" fill="#fff390" d="M19 2h1v2h2v1h-2v2h-1V5h-2V4h2z" />
      </svg>
    </svg>
  )
}
