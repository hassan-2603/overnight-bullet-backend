/**
 * Global async FIFO rate limiter for ALL Zebu MYNT order-mutating API calls
 * (PlaceOrder, ModifyOrder, CancelOrder).
 *
 * Guarantees:
 * - Minimum 115 ms spacing between consecutive order API calls
 * - Maximum 8 calls per rolling 1,000 ms window (< 10 orders/sec exchange limit)
 */
export class GlobalOrderRateLimiter {
  private readonly minSpacingMs: number;
  private readonly maxPerWindow: number;
  private readonly windowMs: number;
  private queue: Promise<void> = Promise.resolve();
  private timestamps: number[] = [];

  constructor(options?: { minSpacingMs?: number; maxPerWindow?: number; windowMs?: number }) {
    this.minSpacingMs = options?.minSpacingMs ?? 115;
    this.maxPerWindow = options?.maxPerWindow ?? 8;
    this.windowMs = options?.windowMs ?? 1000;
  }

  public schedule<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      await this.waitForSlot();
      this.timestamps.push(Date.now());
      return fn();
    });

    // Keep queue chain alive even if an individual call rejects
    this.queue = run.then(
      () => undefined,
      () => undefined
    );

    return run;
  }

  private async waitForSlot(): Promise<void> {
    while (true) {
      const now = Date.now();
      this.timestamps = this.timestamps.filter((t) => now - t < this.windowMs);

      let waitMs = 0;

      if (this.timestamps.length > 0) {
        const sinceLast = now - this.timestamps[this.timestamps.length - 1];
        if (sinceLast < this.minSpacingMs) {
          waitMs = Math.max(waitMs, this.minSpacingMs - sinceLast);
        }
      }

      if (this.timestamps.length >= this.maxPerWindow) {
        const oldest = this.timestamps[0];
        const untilWindowFree = this.windowMs - (now - oldest) + 2;
        if (untilWindowFree > 0) {
          waitMs = Math.max(waitMs, untilWindowFree);
        }
      }

      if (waitMs <= 0) return;
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }

  public reset(): void {
    this.timestamps = [];
  }
}

export const globalOrderRateLimiter = new GlobalOrderRateLimiter({
  minSpacingMs: 115,
  maxPerWindow: 8,
  windowMs: 1000,
});
