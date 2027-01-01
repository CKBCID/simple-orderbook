import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { vi } from 'vitest'

// Hook probes render null. React only needs an event target and owner document.
export function testRoot() {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true)
  vi.stubGlobal('window', Object.assign(new EventTarget(), {
    HTMLIFrameElement: class {},
    setTimeout,
    clearTimeout,
  }))
  vi.stubGlobal('document', Object.assign(new EventTarget(), { visibilityState: 'visible' }))
  const container = Object.assign(new EventTarget(), {
    nodeType: 1,
    tagName: 'DIV',
    ownerDocument: document,
  })
  const root = createRoot(container as unknown as HTMLElement)
  return {
    render: (element: React.ReactNode) => act(async () => root.render(element)),
    unmount: () => act(() => root.unmount()),
  }
}
