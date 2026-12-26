/** Which keys to keep so that a straight blend between them stays within `within` of every sample. */
export function keepKeys(count: number, off: (from: number, to: number, at: number) => number, within: number): number[] {
  const kept = new Set([0, count - 1]);
  const spans: Array<[number, number]> = [[0, count - 1]];
  while (spans.length) {
    const [a, b] = spans.pop()!;
    let worst = within;
    let at = -1;
    for (let i = a + 1; i < b; i++) {
      const d = off(a, b, i);
      if (d > worst) [worst, at] = [d, i];
    }
    if (at >= 0) {
      kept.add(at);
      spans.push([a, at], [at, b]);
    }
  }
  return [...kept].sort((x, y) => x - y);
}
