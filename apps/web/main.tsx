import { createRoot } from 'react-dom/client';
import { App } from './app/app.tsx';
import { GoogleAuthorizationResult } from './settings/google-authorization-result.tsx';
import { ModelAuthorizationResult } from './settings/model-authorization-result.tsx';
import './styles.css';

const root = document.getElementById('root');
const parameters = new URLSearchParams(location.hash.slice(1));
if (root) createRoot(root).render(location.pathname === '/settings' && parameters.has('googleOAuth')
  ? <GoogleAuthorizationResult /> : location.pathname === '/settings' && parameters.has('modelOAuth')
    ? <ModelAuthorizationResult /> : <App />);
