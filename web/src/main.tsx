import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import { initializeAuth } from './auth.ts';
import './style.css';
await initializeAuth();
createRoot(document.getElementById('root')!).render(<App/>);
