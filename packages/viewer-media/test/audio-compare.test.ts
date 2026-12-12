import { describe, expect, it } from 'vitest';
import {
  buildAudioShareParams,
  computeTakeSlice,
  formatAudioTime,
  parseAudioShareParams,
  parseAudioTime,
} from '../src/audio-compare-logic.js';

describe('audio-compare timing & scheduling helpers', () => {
  it('formats and parses song-clock times accurately', () => {
    expect(formatAudioTime(0)).toBe('0:00.0');
    expect(formatAudioTime(78)).toBe('1:18.0');
    expect(formatAudioTime(84.24)).toBe('1:24.2');
    expect(formatAudioTime(84.24, false)).toBe('1:24');

    expect(parseAudioTime('84.5')).toBeCloseTo(84.5);
    expect(parseAudioTime('1:24.5')).toBeCloseTo(84.5);
    expect(parseAudioTime('1:18')).toBeCloseTo(78);
    expect(parseAudioTime('bad')).toBeNull();
    expect(parseAudioTime('1:65')).toBeNull();
  });

  it('computes exact Web Audio slices and returns silence outside take bounds', () => {
    // Take spans [78, 94] (origin 78, duration 16).
    expect(computeTakeSlice(78, 16, 78, 94)).toEqual({
      delaySec: 0,
      bufferOffset: 0,
      playDuration: 16,
    });

    // Mid-loop seek at 84s (6s into the 16s excerpt):
    expect(computeTakeSlice(78, 16, 84, 94)).toEqual({
      delaySec: 0,
      bufferOffset: 6,
      playDuration: 10,
    });

    // Shorter take [78, 88] inside longer loop [78, 94] must stop at 10s (never wrap early):
    expect(computeTakeSlice(78, 10, 78, 94)).toEqual({
      delaySec: 0,
      bufferOffset: 0,
      playDuration: 10,
    });

    // Shorter take [78, 88] when playhead is past its end (90..94) -> pure silence (null):
    expect(computeTakeSlice(78, 10, 90, 94)).toBeNull();

    // Delayed-entry take [82, 94] when loop starts at 78 -> delays start by 4s:
    expect(computeTakeSlice(82, 12, 78, 94)).toEqual({
      delaySec: 4,
      bufferOffset: 0,
      playDuration: 12,
    });
  });

  it('round-trips deep-link share query parameters', () => {
    const params = buildAudioShareParams({
      groupId: 'handoff',
      takeId: 'softer',
      songTime: 84.2,
      loopStart: 78,
      loopEnd: 94,
      repeat: true,
    });
    expect(params.toString()).toBe('group=handoff&take=softer&t=84.2&loop=78..94');

    const parsed = parseAudioShareParams('?' + params.toString());
    expect(parsed).toEqual({
      groupId: 'handoff',
      takeId: 'softer',
      songTime: 84.2,
      loopStart: 78,
      loopEnd: 94,
      repeat: true,
    });
  });
});
