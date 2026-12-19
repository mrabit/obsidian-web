import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './styles.css'
import { ShareView } from './components/ShareView.tsx'

const container = document.getElementById('root')
if (!container) {
  throw new Error('缺少 #root 挂载节点')
}

createRoot(container).render(
  <StrictMode>
    <ShareView />
  </StrictMode>,
)
