import { render } from 'preact';
import { defineMeshViewerElement } from '@asset-studio/viewer-mesh';
import { defineAllMediaElements } from '@asset-studio/viewer-media';
import { registerPluginKitElements } from '@asset-studio/plugin-kit';
import { App } from './App.js';
import { ListenPage } from './ListenPage.js';
import { applyStudioTheme } from './themes.js';

// Apply saved theme before initial render to prevent theme flash.
applyStudioTheme();

defineMeshViewerElement();
defineAllMediaElements();
registerPluginKitElements();

// Load heavy 3D/editor web components as async chunks so app.js stays well under
// remote proxy/gRPC payload limits and boots the shell immediately.
// Browsers automatically upgrade existing <as-*> elements once customElements.define runs.
void import('@asset-studio/viewer-vdtm').then((m) => m.defineVdtmViewerElement());
void import('@asset-studio/viewer-splat').then((m) => m.defineSplatViewerElement());
void import('@asset-studio/editors').then((m) => m.defineAllEditorElements());

function matchListenBatchId(pathname: string): string | null {
  const m = pathname.match(/^\/listen\/([^/]+)\/?$/);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

const root = document.getElementById('app');
if (root) {
  const listenBatchId = matchListenBatchId(window.location.pathname);
  if (listenBatchId) {
    render(<ListenPage batchId={listenBatchId} />, root);
  } else {
    render(<App />, root);
  }
}
