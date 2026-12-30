import type { ActorHand, ActorHandCommand } from './hand-intent.js';

export interface HandoffPlan {
  prop: string;
  from: ActorHand;
  to: ActorHand;
  /** Seconds of uninterrupted contact needed before transferring. */
  secureSec: number;
  /** Time for the supported arm to resume its own motion after the switch. */
  blendSec?: number;
  /** Deadline on the shared simulation clock, including time to close. */
  deadlineSec: number;
}
export type HandoffPhase = 'offered' | 'shared' | 'transferred' | 'withdrawn';
export interface HandoffSample {
  /** Actual driver of the shared object on this tick. */
  owner?: ActorHand;
  /** Both hands are in contact, the receiver is willing and can close. */
  ready: boolean;
  cancel?: boolean;
}

/** One exchange of an already held prop. The giver retains control while
 * the recipient supports it. Contact loss restarts the confirmation clock.
 * On withdrawal the still-loaded giver can return or continue carrying it. */
export function createPropHandoff({ prop, from, to, secureSec, deadlineSec, blendSec = 0.16 }: HandoffPlan) {
  let phase: HandoffPhase = 'offered';
  let since: number | undefined, decidedAt: number | undefined;
  function advance(timeSec: number, sample: HandoffSample): ActorHandCommand[] {
    if (phase === 'transferred' || phase === 'withdrawn') return [];
    const loaded = from.actor === sample.owner?.actor && from.side === sample.owner.side;
    if (!loaded || sample.cancel || timeSec >= deadlineSec || !sample.ready) {
      const commands: ActorHandCommand[] = phase === 'shared' ? [{ ...to, mode: 'free', blendSec }] : [];
      phase = !loaded || sample.cancel || timeSec >= deadlineSec ? 'withdrawn' : 'offered';
      if (phase === 'withdrawn') decidedAt = timeSec;
      since = undefined;
      return commands;
    }
    if (since === undefined && secureSec > 0) {
      since = timeSec;
      phase = 'shared';
      return [{ ...to, mode: 'support', anchor: prop, blendSec: 0 }];
    }
    if (since !== undefined && timeSec - since + 1e-7 < secureSec) return [];
    decidedAt = timeSec;
    phase = 'transferred';
    return [
      { ...from, mode: 'release', blendSec },
      { ...to, mode: 'hold', prop, blendSec },
    ];
  }
  return {
    advance,
    get phase() {
      return phase;
    },
    get decidedAt() {
      return decidedAt;
    },
  };
}
