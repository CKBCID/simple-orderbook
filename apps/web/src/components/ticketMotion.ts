/** Expand from the preview button, or play the same timeline in reverse. */
export function turnTicket(
  form: HTMLFormElement,
  receipt: HTMLDivElement,
  closing: boolean,
  done: () => void,
) {
  if (window.matchMedia('(prefers-reduced-motion: reduce)').matches || !receipt.animate) {
    done()
    return
  }

  const preview = form.querySelector<HTMLButtonElement>('#preview')!
  const button = preview.getBoundingClientRect()
  const card = receipt.getBoundingClientRect()
  const inset = [
    button.top - card.top,
    card.right - button.right,
    card.bottom - button.bottom,
    button.left - card.left,
  ]
  const origin = 'inset(' + inset.map((n) => n + 'px').join(' ') + ' round 6px)'
  const expanded = 'inset(0 round 0 0 6px 6px)'
  const ease = 'cubic-bezier(.2,.76,.22,1)'
  const animations: Animation[] = []

  function play(element: Element, frames: Keyframe[]) {
    const animation = element.animate(frames, {
      duration: 620,
      direction: closing ? 'reverse' : 'normal',
      fill: 'both',
    })
    animations.push(animation)
    return animation
  }

  play(preview, [
    { transform: 'scale(1)', opacity: 1 },
    { offset: 0.09, transform: 'scale(.962)', opacity: 0.86 },
    { offset: 0.17, transform: 'scale(1)', opacity: 0 },
    { opacity: 0 },
  ])
  play(form, [
    { filter: 'none', opacity: 1 },
    { offset: 0.12, filter: 'none', opacity: 1 },
    { offset: 0.46, filter: 'blur(2px)', opacity: 0.57 },
    { offset: 0.72, filter: 'blur(2px)', opacity: 0 },
    { opacity: 0 },
  ])
  const reveal = play(receipt, [
    { opacity: 0, clipPath: origin },
    { offset: 0.075, opacity: 0, clipPath: origin },
    { offset: 0.13, opacity: 1, clipPath: origin, easing: 'cubic-bezier(.52,.025,.17,1)' },
    { offset: 0.76, opacity: 1, clipPath: expanded },
    { opacity: 1, clipPath: expanded },
  ])
  receipt.querySelectorAll('[data-enter]').forEach((element, index, elements) => {
    const offset = 0.3 + (1 - index / elements.length) * 0.25
    play(element, [
      { opacity: 0, transform: 'translateY(9px)' },
      { offset, opacity: 0, transform: 'translateY(9px)', easing: ease },
      { offset: offset + 0.39, opacity: 1, transform: 'none' },
      { opacity: 1, transform: 'none' },
    ])
  })
  play(receipt.querySelector('#submitOrder')!, [
    { opacity: 0, transform: 'scale(.8)' },
    { offset: 0.35, opacity: 0, transform: 'scale(.8)', easing: ease },
    { offset: 0.78, opacity: 1, transform: 'scale(1.045)', easing: 'ease-in-out' },
    { opacity: 1, transform: 'none' },
  ])
  reveal.onfinish = done
  return () => {
    reveal.onfinish = null
    animations.forEach((animation) => animation.cancel())
  }
}
