export * from './image-compare.js';
export * from './video-player.js';
export * from './sprite-player.js';
export * from './tileset-tester.js';
export * from './audio-bank.js';
export * from './audio-compare.js';
export * from './review-annotator.js';

import { defineImageCompareElement } from './image-compare.js';
import { defineVideoPlayerElement } from './video-player.js';
import { defineSpritePlayerElement } from './sprite-player.js';
import { defineTilesetTesterElement } from './tileset-tester.js';
import { defineAudioBankElement } from './audio-bank.js';
import { defineAudioCompareElement } from './audio-compare.js';
import { defineReviewAnnotatorElement } from './review-annotator.js';

export function defineAllMediaElements(): void {
  defineImageCompareElement();
  defineVideoPlayerElement();
  defineSpritePlayerElement();
  defineTilesetTesterElement();
  defineAudioBankElement();
  defineAudioCompareElement();
  defineReviewAnnotatorElement();
}
