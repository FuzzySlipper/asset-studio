import { render } from 'preact';
import { defineVdtmViewerElement } from '@asset-studio/viewer-vdtm';
import { defineMeshViewerElement } from '@asset-studio/viewer-mesh';
import { defineSplatViewerElement } from '@asset-studio/viewer-splat';
import { defineAllMediaElements } from '@asset-studio/viewer-media';
import { defineAllEditorElements } from '@asset-studio/editors';
import { registerPluginKitElements } from '@asset-studio/plugin-kit';
import { App } from './App.js';

defineVdtmViewerElement();
defineMeshViewerElement();
defineSplatViewerElement();
defineAllMediaElements();
defineAllEditorElements();
registerPluginKitElements();

const root = document.getElementById('app');
if (root) {
  render(<App />, root);
}
