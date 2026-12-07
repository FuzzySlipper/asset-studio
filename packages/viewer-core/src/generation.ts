/**
 * Monotonic generation counter for cancelling stale async asset loads
 * when rapidly flicking through assets in a catalog or switching variants.
 */
export class GenerationGate {
  private current = 0;

  next(): number {
    this.current += 1;
    return this.current;
  }

  isCurrent(token: number): boolean {
    return token === this.current;
  }

  invalidate(): void {
    this.current += 1;
  }
}
