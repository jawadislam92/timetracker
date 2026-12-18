import React from 'react';
import { createRoot } from 'react-dom/client';
import { ready } from './bridge.js';
import App from './App.jsx';
import './styles.css';

const front = () => document.documentElement.toggleAttribute('data-behind', !document.hasFocus());
window.addEventListener('focus', front);
window.addEventListener('blur', front);
front();

ready.then(() => createRoot(document.getElementById('root')).render(<App />));
