import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'
import ErrorBoundary from './components/common/ErrorBoundary.jsx'
import { onForegroundMessage } from './utils/notificationUtils.js'
import { showForegroundPush } from './utils/pushDisplay.js'

// Every push that reaches a visible Zeebac tab becomes a Windows/Android
// notification, whichever panel (customer, store, rider) is signed in or shown.
// Without a page listener Chrome hands the push to the page and nothing is
// displayed at all. The service worker dedups, so App.jsx's own listener
// handling the same push does not show it twice.
onForegroundMessage((payload) => { showForegroundPush(payload).catch(() => {}) })

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <ErrorBoundary>
      <App />
    </ErrorBoundary>
  </StrictMode>,
)

// Hand over from index.html's boot splash once React has painted. Fading it out
// after a frame keeps the transition seamless: the boot splash and the React
// splash share the same background, so there is no flash between them.
requestAnimationFrame(() => {
  const boot = document.getElementById('boot-splash')
  if (!boot) return
  boot.classList.add('is-hidden')
  boot.addEventListener('transitionend', () => boot.remove(), { once: true })
  setTimeout(() => boot.remove(), 600)
})
