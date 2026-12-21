import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startMinuteTicker } from '../src/ticker';

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.UTC(2026, 5, 10, 12, 0, 30));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('the minute ticker', () => {
  it('ticks just after each full minute until stopped', () => {
    const times: number[] = [];
    const ticker = startMinuteTicker(() => times.push(Date.now()));
    vi.advanceTimersByTime(29_000);
    expect(times).toEqual([]);
    vi.advanceTimersByTime(1_005);
    expect(times).toEqual([Date.UTC(2026, 5, 10, 12, 1, 0, 5)]);
    vi.advanceTimersByTime(60_000);
    expect(times).toHaveLength(2);
    expect(times[1]! % 60_000).toBe(5);
    ticker.stop();
    vi.advanceTimersByTime(5 * 60_000);
    expect(times).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
