/** Something that runs `tick` at the start of every minute until stopped. */
export interface MinuteTicker {
  stop(): void;
}

/**
 * Calls `tick` a moment after each full minute of `clock`, so a job's `at` time is met within a
 * second or so. The timer doesn't keep the process alive.
 */
export function startMinuteTicker(tick: () => void, clock: () => number = Date.now): MinuteTicker {
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  const schedule = () => {
    const now = clock();
    // A few milliseconds past the minute, so a timer that fires early still lands in the new minute.
    timer = setTimeout(fire, 60_000 - (now % 60_000) + 5);
    timer.unref?.();
  };
  const fire = () => {
    if (stopped) return;
    schedule();
    tick();
  };
  schedule();
  return {
    stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
