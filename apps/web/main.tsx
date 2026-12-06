import { createRoot } from 'react-dom/client';
import { App } from './app/app.tsx';
import { GoogleAuthorizationResult } from './settings/google-authorization-result.tsx';
import './styles.css';

const root = document.getElementById('root');
if (root) createRoot(root).render(location.pathname === '/settings' && new URLSearchParams(location.hash.slice(1)).has('googleOAuth')
  ? <GoogleAuthorizationResult /> : <App />);
