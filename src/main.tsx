import React from 'react';
import ReactDOM from 'react-dom/client';
import './index.css';
import './services/fontCatalog.css';
import './platform-macos.css';
import App from './App';
import { startDesktop } from './services/desktop';
import { startAlbumBackdrop } from './services/albumBackdrop';
import { startCustomPalettes } from './services/customPalette';
import { startCustomFonts } from './services/customFonts';
import { startPlatform } from './services/platform';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('SYNAPSE root mount element #root not found');
}

// html[data-platform] first, so the first paint already has the right chrome
startPlatform();

// Follow the playing track's cover for the album backdrop (ambient field + visualizer)
startAlbumBackdrop();
// Paint any saved custom palette over the active theme
startCustomPalettes();
// Apply any saved per-theme Display / Body fonts
startCustomFonts();
void startDesktop();

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
