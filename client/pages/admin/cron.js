import './cron.scss';
import createRefreshButton from 'components/refreshButton';
import { Badge, Disclosure, Notice, Panel } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { emptyState } from 'components/ui/empty';
import { BOARDS, skeletonPanels } from 'components/ui/skeleton';
import { fromNow } from 'lib/relativeTime';
import { formatDuration } from './trafficFormat';

const STATES = {
  ok: { text: 'ok', tone: 'good' },
  failed: { text: 'failed', tone: 'bad' },
  interrupted: { text: 'interrupted', tone: 'warning' },
  running: { text: 'running', tone: 'info' },
};
const PROBLEMS = ['failed', 'interrupted'];
/** Runs that are shown at once. The others open. */
const SHOWN = 10;

/** The cron jobs and how their runs went, from server/lib/adminCron.js. It only shows them. */
export default function Cron({ signal }) {
  const board = createBoard({ signal, skeleton: BOARDS.cron });
  const lists = <div className='cron-lists'>{skeletonPanels(2, { silent: true })}</div>;
  const root = (
    <div className='cron'>
      {board.root}
      {lists}
    </div>
  );
  let ready = false;
  const refresh = createRefreshButton({ label: 'Refresh cron jobs', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Every worker of the server schedules every job, and the one that claims a planned time first runs it. Schedules are in the time of the server, next and last runs in yours. The days of the strips are in UTC, and runs are kept for 90 days.',
    'Failed means that the job ended with an error. Interrupted means that its process stopped before the end, such as during a deploy. Such a run is not repeated, except for store sales and the backup check, which run once more after the start.',
    'Some jobs catch their own errors and count them under another name (Razorpay sync, Download cleanup, Backup check), so their run ends without an error. For those, the failures in a row tell the truth: the count goes back to zero when the job works again, and the admin gets an email when it reaches its limit.',
    'A run counts as running while a process with its number exists on the server, for a day at most: after a restart of the server that can be another program.',
  ];
  refresh.run(false);
  return root;

  async function load() {
    try {
      const res = await fetch('/api/admin/insights/cron', { signal });
      if (!res.ok) throw new Error(`Server error (${res.status})`);
      const data = await res.json();
      if (signal.aborted) return false;
      // The clock of the server, so that a wrong one here does not move the times.
      const now = data.now ?? Date.now();
      board.update(createCards(data, now));
      lists.replaceChildren(
        <Jobs data={data} now={now} />,
        <Runs
          title='Cron runs that failed or were interrupted'
          text='The latest of the last 90 days'
          runs={data.problems}
          now={now}
          empty={{ icon: 'check_circle', title: 'No run failed', text: 'Runs that end with an error or stop before their end appear here.' }}
        />,
        <Runs
          title='Latest cron runs'
          text='Of all jobs, by their planned time, newest first'
          runs={data.runs}
          now={now}
          empty={{ icon: 'access_time', title: 'No runs yet', text: 'Every run of a job appears here.' }}
        />,
      );
      ready = true;
      return true;
    } catch (error) {
      if (signal.aborted) return false;
      console.error('Failed to load cron jobs', error);
      if (!ready) {
        board.showError('Failed to load cron jobs. Refresh to try again.');
        lists.replaceChildren();
      }
      return false;
    }
  }
}

function createCards({ jobs, alerts, totals }, now) {
  const { day, month } = totals;
  const dayProblems = day.failed + day.interrupted;
  const monthProblems = month.failed + month.interrupted;
  // Also what fails under a name that belongs to no job of the list.
  const scheduled = jobs.filter((job) => job.scheduled);
  // A job that is no longer scheduled keeps its last state for good, so it doesn't count.
  const failing = scheduled.filter(hasProblem).length + strayAlerts(jobs, alerts).length;
  const [next] = jobs.filter((job) => job.next).sort((a, b) => a.next - b.next);
  return [
    {
      id: 'failing',
      node: (
        <Card
          title='Cron jobs failing now'
          value={failing}
          icon={failing ? 'report' : 'check_circle'}
          note={`Of ${count(scheduled.length, 'scheduled job')}, by their last run`}
          tone={failing ? 'bad' : 'good'}
        />
      ),
    },
    {
      id: 'day',
      node: (
        <Card
          title='Cron runs in 24 hours'
          value={day.runs}
          icon='sync'
          note={dayProblems ? `${dayProblems.toLocaleString()} failed or interrupted` : 'None failed or interrupted'}
          tone={dayProblems ? 'warning' : undefined}
        />
      ),
    },
    {
      id: 'problems',
      node: (
        <Card
          title='Cron runs with problems'
          value={monthProblems}
          icon='warning'
          note={`Failed or interrupted, of ${count(month.runs, 'run')} in 30 days`}
          tone={monthProblems ? 'warning' : undefined}
        />
      ),
    },
    {
      id: 'next',
      node: (
        <Card
          title='Next cron run'
          value={0}
          text={next ? fromNow(new Date(next.next), now) : '—'}
          icon='access_time'
          note={next ? `${next.name}, ${localTime(next.next)}` : 'No job is scheduled in this server'}
        />
      ),
    },
  ];
}

/** Every job in one row: what it is, how its last run went, when the next one is, and each of the last 30 days. */
function Jobs({ data: { jobs, alerts, timeZone }, now }) {
  const stray = strayAlerts(jobs, alerts);
  return (
    <Panel title='Cron jobs' text={`Their last run and each of the last 30 days${timeZone ? `, schedules in the time of ${timeZone}` : ''}`}>
      {stray.map((alert) => (
        <Notice tone='bad' text={alertText(alert)} />
      ))}
      {jobs.length ? (
        <ul className='cron-jobs'>
          {jobs.map((job) => (
            <Job job={job} now={now} />
          ))}
        </ul>
      ) : (
        emptyState({ icon: 'access_time', title: 'No cron jobs', text: 'Jobs appear here once the server has scheduled or run one.' })
      )}
    </Panel>
  );
}

function Job({ job, now }) {
  const { name, description, scheduled, cronTime, next, last, days, alerts } = job;
  const code = <code>{cronTime}</code>;
  const notPlanned = scheduled ? 'Unknown' : '—';
  const schedule = cronTime ? describeSchedule(cronTime) : 'No longer scheduled in this server';
  return (
    <li className='cron-job'>
      <div className='cron-job-name'>
        <strong>{name}</strong>
        {jobBadge(job)}
      </div>
      <p className='cron-job-about'>{[description, schedule].filter(Boolean).join('. ')}</p>
      <dl className='cron-job-times'>
        <div>
          <dt>Last run</dt>
          <dd>{last ? lastText(last, now) : 'Never'}</dd>
        </div>
        <div>
          <dt>Next run</dt>
          <dd>{next ? `${fromNow(new Date(next), now)}, ${localTime(next)}` : notPlanned}</dd>
        </div>
        {cronTime && (
          <div>
            <dt>Cron time</dt>
            <dd>{code}</dd>
          </div>
        )}
      </dl>
      <Days days={days} />
      {last?.error && <Notice tone='bad' text={`Last run: ${last.error}`} />}
      {alerts.map((alert) => (
        <Notice tone='bad' text={alertText(alert)} />
      ))}
    </li>
  );
}

/** One mark per day, today last: green if all runs worked, and the worst of them otherwise. */
function Days({ days }) {
  const bad = days.filter((day) => dayState(day) !== 'ok' && dayState(day) !== 'none').length;
  const ran = days.filter(({ runs }) => runs > 0).length;
  const label = ran
    ? `${count(bad, 'day')} with failed or interrupted runs in the last ${days.length} days`
    : `No runs in the last ${days.length} days`;
  return (
    <div className='cron-days' role='img' aria-label={label}>
      {days.map((day) => (
        <span data-state={dayState(day)} title={dayText(day)} />
      ))}
    </div>
  );
}

function dayState({ runs, failed, interrupted }) {
  if (failed) return 'failed';
  if (interrupted) return 'interrupted';
  return runs ? 'ok' : 'none';
}

function dayText({ day, runs, failed, interrupted }) {
  const date = new Date(`${day}T00:00:00Z`).toLocaleDateString(undefined, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  if (!runs) return `${date}: no runs`;
  const problems = [failed && `${failed.toLocaleString()} failed`, interrupted && `${interrupted.toLocaleString()} interrupted`].filter(Boolean);
  return `${date}: ${count(runs, 'run')}${problems.length ? `, ${problems.join(', ')}` : ''}`;
}

/** A list of runs. Only the first ones are shown at once, because a job that runs every few minutes fills it. */
function Runs({ title, text, runs, now, empty }) {
  const rows = runs.map((run) => <Run run={run} now={now} />);
  return (
    <Panel title={title} text={text}>
      {rows.length ? <ul className='cron-runs'>{rows.slice(0, SHOWN)}</ul> : emptyState(empty)}
      {rows.length > SHOWN && (
        <Disclosure summary={`${count(rows.length - SHOWN, 'earlier run')}`}>
          <ul className='cron-runs'>{rows.slice(SHOWN)}</ul>
        </Disclosure>
      )}
    </Panel>
  );
}

function Run({ run, now }) {
  const { job, at, started, error } = run;
  return (
    <li title={`Started ${new Date(started ?? at).toLocaleString()}`}>
      <Badge {...STATES[run.status]} />
      <strong>{job}</strong>
      <time>{localTime(at)}</time>
      <span className='cron-run-note'>{runNote(run, now)}</span>
      {error && <span className='cron-run-error'>{error}</span>}
    </li>
  );
}

/** How long a run took, or since when it is going. */
function runNote({ at, started, duration, status, repeated }, now) {
  const again = repeated ? ', second attempt' : '';
  if (status === 'running') return `For ${formatDuration(Math.max(0, now - (started ?? at)))}${again}`;
  if (status === 'interrupted') return `Stopped before the end${again}`;
  return `Took ${took(duration)}`;
}

function lastText(run, now) {
  const when = fromNow(new Date(run.started ?? run.at), now);
  if (run.status === 'running') return `Started ${when}`;
  if (run.status === 'interrupted') return `${when}, stopped before the end`;
  return `${when}, took ${took(run.duration)}`;
}

function jobBadge(job) {
  const { last, alerts } = job;
  if (last && last.status !== 'ok') return <Badge {...STATES[last.status]} />;
  // Its runs end without an error, because it catches them.
  if (alerts.length) return <Badge text='failing' tone='bad' />;
  return last ? <Badge {...STATES.ok} /> : <Badge text='no runs' />;
}

function hasProblem({ last, alerts }) {
  return alerts.length > 0 || (last && PROBLEMS.includes(last.status));
}

/** Failures that are counted under a name that belongs to no job of the list. */
function strayAlerts(jobs, alerts) {
  return alerts.filter(({ job }) => !jobs.some(({ name }) => name === job));
}

function alertText({ label, failures }) {
  return `${label} failed ${failures === 1 ? 'once' : `${failures.toLocaleString()} times in a row`}, which its runs do not show`;
}

/** A cron time in words, for the ones that the jobs use. Others stay as they are. */
export function describeSchedule(cronTime) {
  const [minute, hour, day, month, weekday, ...rest] = cronTime.trim().split(/\s+/);
  if (rest.length || weekday === undefined || month !== '*' || weekday !== '*') return cronTime;
  const number = (text) => (/^\d+$/.test(text) ? Number(text) : null);
  const step = (text) => number(/^\*\/(\d+)$/.exec(text)?.[1] ?? '');
  const every = (amount, unit) => (amount === 1 ? `Every ${unit}` : `Every ${amount} ${unit}s`);
  const clock = number(hour) !== null && number(minute) !== null ? `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}` : null;
  if (clock) {
    if (day === '*') return `Every day at ${clock}`;
    if (number(day) !== null) return `On day ${day} of every month at ${clock}`;
    return cronTime;
  }
  if (day !== '*') return cronTime;
  if (hour === '*') {
    if (minute === '*') return 'Every minute';
    if (step(minute)) return every(step(minute), 'minute');
    // Such as `7-59/15`, which starts at minute 7.
    const from = /^(\d+)-59\/(\d+)$/.exec(minute);
    if (from) return `${every(Number(from[2]), 'minute')}, from minute ${from[1]} of the hour`;
    if (number(minute) !== null) return `Every hour at minute ${minute}`;
  }
  if (step(hour) && number(minute) !== null) return `${every(step(hour), 'hour')}, at minute ${minute}`;
  return cronTime;
}

/** Times are saved in whole seconds, so a short run has none. */
function took(duration) {
  return duration >= 1000 ? formatDuration(duration) : 'under a second';
}

/** In the time of the person who looks at it. */
function localTime(ms) {
  return new Date(ms).toLocaleString(undefined, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function count(number, one, many = `${one}s`) {
  return `${number.toLocaleString()} ${number === 1 ? one : many}`;
}
