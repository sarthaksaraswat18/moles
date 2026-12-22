import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import AdminDashboard from './AdminDashboard.tsx'

const RootApp = window.location.pathname.replace(/\/$/, '') === '/admin' ? AdminDashboard : App

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <RootApp />
  </StrictMode>,
)
