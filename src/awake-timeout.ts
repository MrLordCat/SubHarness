const STEP_MS = 10_000;

/**
 * Like setTimeout, but the time the computer slept does not count: a turn or a check that was cut off by sleep
 * gets the rest of its time after waking up instead of failing at once.
 */
export function awakeTimeout(callback: () => void, delayMs: number, options: { stepMs?: number; now?: () => number } = {}): { cancel(): void } {
	const now = options.now ?? Date.now;
	const step = Math.max(1, Math.min(options.stepMs ?? STEP_MS, delayMs));
	let left = delayMs;
	let last = now();
	let timer: NodeJS.Timeout;
	const schedule = (): void => {
		timer = setTimeout(() => {
			const current = now();
			// Timers stand still during sleep, so a gap much longer than the step was not spent working.
			left -= Math.min(Math.max(0, current - last), step * 2);
			last = current;
			if (left <= 0) {
				callback();
			} else {
				schedule();
			}
		}, Math.min(step, left));
	};
	schedule();
	return { cancel: () => clearTimeout(timer) };
}
