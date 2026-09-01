import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import './services/fontCatalog.css';
import App from './App';
import { startAlbumBackdrop } from './services/albumBackdrop';
import { startCustomPalettes } from './services/customPalette';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('SYNAPSE root mount element #root not found');
}

// Follow the playing track's cover for the album backdrop (ambient field + visualizer)
startAlbumBackdrop();
// Paint any saved custom palette over the active theme
startCustomPalettes();

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
