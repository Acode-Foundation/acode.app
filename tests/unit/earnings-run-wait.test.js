import { CronTime } from 'cron';
import { AFTER_MS, BEFORE_MS, EARNINGS_TIME, isNear, LIMIT_MS, waitForEarningsRun } from '../../server/lib/earningsRunWait';

const MINUTE = 60_000;
/** A planned start of the run, in the time of this machine, as the server plans it in its own. */
const START = new CronTime(EARNINGS_TIME).getNextDateFrom(new Date('2026-12-10T00:00:00Z')).toMillis();

afterEach(() => vi.useRealTimers());

it('is near from 10 minutes before the start of the run until 2 minutes after it', () => {
  expect(new Date(START).getDate()).toBe(16);
  expect([BEFORE_MS, AFTER_MS]).toEqual([10 * MINUTE, 2 * MINUTE]);
  const near = (offset) => isNear(EARNINGS_TIME, START + offset);
  expect(near(-11 * MINUTE)).toBe(false);
  expect(near(-10 * MINUTE)).toBe(true);
  expect(near(-1000)).toBe(true);
  expect(near(0)).toBe(true);
  expect(near(AFTER_MS - 1000)).toBe(true);
  expect(near(AFTER_MS + 1000)).toBe(false);
  expect(near(24 * 60 * MINUTE)).toBe(false);
});

it('lets a deploy go on at once when no run is going or about to start', async () => {
  vi.useFakeTimers({ now: START - 60 * MINUTE });
  const onWait = vi.fn();
  expect(await waitForEarningsRun({ isRunning: () => false, onWait })).toBe(true);
  expect(Date.now()).toBe(START - 60 * MINUTE);
  expect(onWait).not.toHaveBeenCalled();
});

it('holds a deploy that comes right before the run until the run has ended', async () => {
  // Otherwise a worker that is not replaced yet claims the run at its time, and is stopped 25 seconds later.
  vi.useFakeTimers({ now: START - 30_000 });
  const ENDS = START + 6 * MINUTE;
  // A worker claims it a few seconds late.
  const isRunning = () => Date.now() >= START + 5000 && Date.now() < ENDS;
  const onWait = vi.fn();
  const done = vi.fn();
  const waiting = waitForEarningsRun({ isRunning, onWait }).then(done);

  await vi.advanceTimersByTimeAsync(30_000 + MINUTE);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(4 * MINUTE);
  expect(done).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2 * MINUTE);
  await waiting;
  expect(done).toHaveBeenCalledWith(true);
  expect(Date.now()).toBeGreaterThanOrEqual(ENDS);
  expect(onWait).toHaveBeenCalledOnce();
});

it('gives up when the run takes longer than a deploy may wait', async () => {
  vi.useFakeTimers({ now: START + MINUTE });
  const waiting = waitForEarningsRun({ isRunning: () => true });
  await vi.advanceTimersByTimeAsync(LIMIT_MS + MINUTE);
  expect(await waiting).toBe(false);
});
