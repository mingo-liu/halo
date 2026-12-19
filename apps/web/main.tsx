import { lazy, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import { App } from './app/app.tsx';
import './styles.css';

const GoogleAuthorizationResult = lazy(() => import('./settings/google-authorization-result.tsx').then((module) => ({ default: module.GoogleAuthorizationResult })));
const ModelAuthorizationResult = lazy(() => import('./settings/model-authorization-result.tsx').then((module) => ({ default: module.ModelAuthorizationResult })));

const root = document.getElementById('root');
const parameters = new URLSearchParams(location.hash.slice(1));
if (root) createRoot(root).render(<Suspense fallback={null}>{location.pathname === '/settings' && parameters.has('googleOAuth')
  ? <GoogleAuthorizationResult /> : location.pathname === '/settings' && parameters.has('modelOAuth')
    ? <ModelAuthorizationResult /> : <App />}</Suspense>);
