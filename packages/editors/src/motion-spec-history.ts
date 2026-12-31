import type { MotionSpec } from '@asset-studio/motion';

const MAX_STEPS = 200;

/** Undo steps for a motion spec. Edits are recorded once they are finished, so a drag is one step. */
export class MotionSpecHistory {
  private past: string[] = [];
  private future: string[] = [];
  private current: string;

  constructor(spec: MotionSpec) {
    this.current = JSON.stringify(spec);
  }

  /** Starts over from another clip. */
  public reset(spec: MotionSpec): void {
    this.past = [];
    this.future = [];
    this.current = JSON.stringify(spec);
  }

  /** Adds a step if anything changed since the last one. */
  public record(spec: MotionSpec): void {
    const next = JSON.stringify(spec);
    if (next === this.current) return;
    this.past.push(this.current);
    if (this.past.length > MAX_STEPS) this.past.shift();
    this.current = next;
    this.future = [];
  }

  public get canUndo(): boolean {
    return this.past.length > 0;
  }

  public get canRedo(): boolean {
    return this.future.length > 0;
  }

  public undo(): MotionSpec | null {
    return this.step(this.past, this.future);
  }

  public redo(): MotionSpec | null {
    return this.step(this.future, this.past);
  }

  private step(from: string[], to: string[]): MotionSpec | null {
    const next = from.pop();
    if (next === undefined) return null;
    to.push(this.current);
    this.current = next;
    return JSON.parse(next) as MotionSpec;
  }
}
