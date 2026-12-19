import React from 'react';
import ReactDOM from 'react-dom/client';
import '@fontsource/syne/700.css';
import '@fontsource/syne/800.css';
import '@fontsource/instrument-serif/400.css';
import '@fontsource/instrument-serif/400-italic.css';
import '@fontsource/bricolage-grotesque/400.css';
import '@fontsource/bricolage-grotesque/500.css';
import '@fontsource/bricolage-grotesque/600.css';
import '@fontsource/bricolage-grotesque/700.css';
import '@fontsource/pixelify-sans/400.css';
import '@fontsource/pixelify-sans/600.css';
import '@fontsource/silkscreen/400.css';
import '@fontsource/jetbrains-mono/400.css';
import '@fontsource/jetbrains-mono/500.css';
import '@fontsource/space-grotesk/400.css';
import '@fontsource/space-grotesk/500.css';
import '@fontsource/space-grotesk/700.css';
import './index.css';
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
