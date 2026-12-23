// Shared pixel art for the header and the full-size game.
export const leaves = ['ggg...ghh', '.ghg.ggh.']
export const drop = [
  '...k...',
  '..ksk..',
  '.kswsk.',
  '.kwssk.',
  'ksssssk',
  'ksssssk',
  '.ksssk.',
  '..kkk..',
]
export const butterfly = ['aa....aa', 'byyooyyb', '.abddba.', '..bdqb..']
export const folded = ['a..a', 'byyb', 'boob', '.dd.']

export function sprout(blink: boolean, smile: boolean) {
  return [
    '......gg......',
    '....ooooooo...',
    '...ohllllllo..',
    '..ohllwlllllo.',
    blink ? '..ohllllllllo.' : '..ohllllldldo.',
    smile ? '..ohllllllllo.' : '..ohllllldldo.',
    smile ? '.ogghhlllbdbo.' : '.ogghhlllblbo.',
    '.ohghhllllllo.',
    '..ohhhlllllo..',
    '...ogghhhho...',
    '....oooooo....',
  ]
}
