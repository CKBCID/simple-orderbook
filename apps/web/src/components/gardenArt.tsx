export const pixels: Record<string, string> = {
  i: '#164731',
  d: '#08703c',
  g: '#31b641',
  h: '#86e42e',
  l: '#d8ff59',
  w: '#fffce4',
  b: '#ff9761',
  y: '#ffdb4f',
  o: '#d97a24',
  k: '#a65520',
}

// Group pixels by ink so the sprite stays crisp without a DOM node per pixel.
export function sprite(x: number, y: number, scale: number, rows: string[]) {
  const paths: Record<string, string> = {}
  rows.forEach((line, r) => {
    for (let col = 0; col < line.length; col++) {
      const ink = line[col]
      if (pixels[ink]) paths[ink] = (paths[ink] ?? '') + 'M' + col + ' ' + r + 'h1v1h-1z'
    }
  })
  return (
    <g transform={'translate(' + x + ' ' + y + ') scale(' + scale + ')'}>
      {Object.entries(paths).map(([ink, d]) => (
        <path key={ink} fill={pixels[ink]} d={d} />
      ))}
    </g>
  )
}

export function sproutBody(x: number, y: number, scale: number) {
  return sprite(x, y, scale, [
    '...........ddd..',
    '..dddd....dgggd.',
    '..dhhgd..dghhhd.',
    '...dgggd.dgggd..',
    '....dddgddddd...',
    '.......dd.......',
    '.....iiiiiii....',
    '...iihllllllii..',
    '..ihllwwlllllli.',
    '..ihlllllllllli.',
    '.ihllllllilili..',
    '.ihllllllilili..',
    '.ihlllllbblbbi..',
    '.ihhllllllllli..',
    '..ighhlllllli...',
    '...igghhhhii....',
    '....iiiiii......',
  ])
}
