import { render } from 'preact';
import { defineVdtmViewerElement } from '@asset-studio/viewer-vdtm';
import { defineMeshViewerElement } from '@asset-studio/viewer-mesh';
import { defineSplatViewerElement } from '@asset-studio/viewer-splat';
import { defineAllMediaElements } from '@asset-studio/viewer-media';
import { defineAllEditorElements } from '@asset-studio/editors';
import { registerPluginKitElements } from '@asset-studio/plugin-kit';
import { App } from './App.js';
import { ListenPage } from './ListenPage.js';

defineVdtmViewerElement();
defineMeshViewerElement();
defineSplatViewerElement();
defineAllMediaElements();
defineAllEditorElements();
registerPluginKitElements();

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
