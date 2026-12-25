import './styles.css'
import { lazy, StrictMode, Suspense } from 'react'
import { createRoot } from 'react-dom/client'
import { TestnetStatus } from './components/TestnetStatus'
import { App } from './App'
import { createMockAdapter } from './adapters/mock'

const env = import.meta.env
const source = new URLSearchParams(location.search).get('source') ?? env.VITE_ORDERBOOK_SOURCE
const WalletApp = lazy(() => import('./WalletApp'))

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {source === 'testnet' ? (
      <Suspense
        fallback={
          <TestnetStatus
            error={undefined}
            stage="module"
            refresh={() => window.location.reload()}
          />
        }
      >
        <WalletApp />
      </Suspense>
    ) : (
      <App adapter={createMockAdapter()} />
    )}
  </StrictMode>,
)
