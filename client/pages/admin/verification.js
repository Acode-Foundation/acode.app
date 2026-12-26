import './verification.scss';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import Input from 'components/input';
import createRefreshButton from 'components/refreshButton';
import { Badge, Button, Disclosure, Facts, Panel, Toolbar } from 'components/ui';
import createBoard from 'components/ui/board';
import Card from 'components/ui/card';
import { emptyState } from 'components/ui/empty';
import Segments from 'components/ui/segments';
import { BOARDS } from 'components/ui/skeleton';
import { formatCompactNumber } from 'lib/formatNumber';
import { SIGNALS } from '../../../shared/verification';
import { showList } from './listInsights';

const FILTERS = [
  { id: 'all', label: 'All', title: 'Ranked', icon: 'person', test: () => true },
  { id: 'ready', label: 'Ready', title: 'Ready', icon: 'verified', test: (c) => c.ready && !c.verified },
  {
    id: 'close',
    label: 'One check left',
    title: 'One check left',
    icon: 'star',
    test: (c) => !c.verified && c.checks.filter(({ pass }) => !pass).length === 1,
  },
  { id: 'flagged', label: 'Flagged', title: 'Flagged', icon: 'warning', test: (c) => c.flags.length > 0 || c.suspicions.length > 0 },
];

export default function Verification({ signal }) {
  let data = { candidates: [], weights: {} };
  let filter = 'all';
  let search = '';
  let includeVerified = false;
  let loaded = false;
  let requestController;
  /** Developers whose details are open, as the list is drawn again after every change. */
  const open = new Set();
  signal.addEventListener('abort', () => requestController?.abort(), { once: true });

  const board = createBoard({ signal, skeleton: BOARDS.verification });
  const filters = <Segments label='Show' options={FILTERS.map(({ id, label }) => [id, label])} value={filter} onChange={setFilter} />;
  const summary = <p className='status-text' role='status' />;
  const list = <ol className='panel-list' />;
  const root = (
    <div className='verification'>
      {board.root}
      <Toolbar className='verification-filters'>
        {filters}
        <Input type='search' name='candidate' label='Find a developer' placeholder='Name or plugin' autocomplete='off' oninput={onSearch} />
        <label>
          <input type='checkbox' onchange={onIncludeVerified} /> Include verified developers
        </label>
      </Toolbar>
      {summary}
      {list}
    </div>
  );

  const refresh = createRefreshButton({ label: 'Refresh candidates', onRefresh: load, signal });
  root.refreshButton = refresh.button;
  root.help = [
    'Each signal is scaled to 0–1 and weighted to a 100-point score. Security strikes in the last year (blocked or rejected uploads, −15 each) and rejected plugins (−3 each) are subtracted, up to −40. The score orders developers; the checklist says who has cleared the bar.',
    'Abuse resistance: each /24 network counts for at most 25 recent downloads, and votes from accounts created under 48 hours before reviewing that never reviewed another developer are removed from the rating. Amber notes mark patterns worth a look (a few networks, single-day spikes, throwaway votes, review bursts). They hold back "Ready" but never decide on their own. Developers see the signals and checklist in the FAQ, not these heuristics.',
    <ul className='verification-signals'>
      {Object.entries(SIGNALS).map(([key, { label, hint }]) => (
        <li>
          <span className={`signal-dot signal-${key}`} /> <strong>{label}</strong> — {hint}
        </li>
      ))}
    </ul>,
  ];
  refresh.run(false);
  return root;

  function setFilter(value) {
    filter = value;
    render();
  }

  function onSearch(e) {
    search = e.target.value.trim().toLowerCase();
    render();
  }

  // Load directly: the refresh button's cooldown would swallow quick toggles.
  function onIncludeVerified(e) {
    includeVerified = e.target.checked;
    load();
  }

  async function load() {
    requestController?.abort();
    requestController = new AbortController();
    const requestSignal = requestController.signal;
    try {
      const res = await fetch(`/api/admin/verification-candidates?includeVerified=${includeVerified}`, { signal: requestSignal });
      const json = await res.json();
      if (!res.ok || json.error) throw new Error(json.error || `Server error (${res.status})`);
      if (requestSignal.aborted) return false;
      data = json;
      render();
      loaded = true;
      return true;
    } catch (error) {
      if (requestSignal.aborted) return false;
      if (!loaded) board.update([]);
      summary.textContent = error.message || 'Failed to load candidates';
      return false;
    }
  }

  function render() {
    const all = data.candidates;
    const { test } = FILTERS.find(({ id }) => id === filter);
    const shown = all.filter((c) => test(c) && (!search || `${c.name} ${c.topPlugin?.name || ''}`.toLowerCase().includes(search)));
    const ready = all.filter((c) => c.ready && !c.verified).length;
    const coverage = data.coverageDays && data.coverageDays < 90 ? ` · momentum estimated from ${data.coverageDays} days of download history` : '';
    summary.textContent = `${all.length} developer${all.length === 1 ? '' : 's'} ranked · ${ready} ready for the badge${coverage}`;
    board.update(
      FILTERS.map(({ id, title, icon, test: matches }) => ({
        id,
        node: (
          <Card
            title={title}
            value={all.filter(matches).length}
            icon={icon}
            pressed={filter === id}
            onclick={() => {
              filters.select(id);
              setFilter(id);
              showList(filters);
            }}
          />
        ),
      })),
    );
    if (!shown.length) {
      list.replaceChildren(
        emptyState({
          tagName: 'li',
          icon: 'verified',
          title: all.length ? 'Nobody matches' : 'No developers to rank yet',
          text: all.length
            ? 'Choose "All" and clear the search to see everyone.'
            : 'Developers appear here with their score once they have an approved plugin.',
        }),
      );
      return;
    }
    list.replaceChildren(...shown.map((candidate) => <Candidate candidate={candidate} rank={all.indexOf(candidate) + 1} />));
  }

  function Candidate({ candidate: c, rank }) {
    const { stats } = c;
    let tone = c.ready ? 'good' : undefined;
    if (c.verified) tone = 'info';
    const button = (
      <Button
        label={c.verified ? 'Revoke' : 'Verify'}
        icon='verified'
        variant={c.verified ? 'secondary' : 'primary'}
        small={true}
        onclick={() => toggleVerified(c)}
      />
    );
    return (
      <Panel tagName='li' className='candidate' tone={tone}>
        <div className='candidate-head'>
          <span className='candidate-rank'>#{rank}</span>
          {c.avatarUrl ? (
            <img className='candidate-avatar' src={c.avatarUrl} alt='' loading='lazy' />
          ) : (
            <span className='candidate-avatar icon person' />
          )}
          <div className='candidate-name'>
            <a href={`/profile/${c.id}`}>{c.name}</a>
            {c.verified && <span className='icon verified' title='Verified' />}
            <Badge tone={c.ready ? 'good' : undefined} text={c.ready ? 'Ready' : 'Not yet'} />
            {c.topPlugin && (
              <span className='muted candidate-top'>
                Top: <a href={`/plugin/${c.topPlugin.id}`}>{c.topPlugin.name}</a>
              </span>
            )}
          </div>
          <div className='candidate-score' title={c.penalty ? `${c.penalty} penalty points applied` : ''}>
            <strong>{c.score}</strong>
            <span className='muted'>/100</span>
          </div>
          {button}
        </div>

        <div className='score-bar' role='img' aria-label={`Score ${c.score} of 100`}>
          {Object.entries(c.breakdown).map(([key, value]) => (
            <span className={`signal-${key}`} style={{ width: `${value}%` }} title={`${SIGNALS[key].label}: ${value} / ${data.weights[key]}`} />
          ))}
          {!!c.penalty && <span className='penalty' style={{ width: `${Math.min(c.penalty, 100)}%` }} title={`Penalty: −${c.penalty}`} />}
        </div>

        {Boolean(c.flags.length || c.suspicions.length) && (
          <ul className='badges'>
            {c.flags.map((flag) => (
              <Badge tagName='li' tone='bad' text={flag} />
            ))}
            {c.suspicions.map((note) => (
              <Badge tagName='li' tone='warning' text={note} />
            ))}
          </ul>
        )}

        <Disclosure
          className='candidate-details'
          summary={`${c.checks.filter(({ pass }) => pass).length} of ${c.checks.length} checks passed`}
          open={open.has(c.id)}
          ontoggle={(e) => (e.target.open ? open.add(c.id) : open.delete(c.id))}
        >
          <Facts
            items={[
              { name: 'Plugins', value: stats.plugins },
              { name: 'Downloads', value: formatCompactNumber(stats.downloads) },
              {
                name: 'Last 90 days',
                value:
                  stats.credibleDownloads === stats.recentDownloads
                    ? formatCompactNumber(stats.recentDownloads)
                    : `${formatCompactNumber(stats.credibleDownloads)} of ${formatCompactNumber(stats.recentDownloads)}`,
              },
              {
                name: 'Rating',
                value:
                  stats.rating === null
                    ? '—'
                    : `${stats.rating}% (${formatCompactNumber(stats.votes)}${stats.discountedVotes ? `, −${stats.discountedVotes}` : ''})`,
              },
              { name: 'Replies', value: stats.replyRate === null ? '—' : `${stats.replyRate}% of ${stats.reviews}` },
              { name: 'Last release', value: stats.daysSinceRelease === null ? '—' : `${stats.daysSinceRelease}d ago` },
              { name: 'Account age', value: `${stats.accountDays}d` },
            ]}
          />

          <ul className='badges'>
            {c.checks.map(({ pass, label }) => (
              <Badge
                tagName='li'
                tone={pass ? 'good' : undefined}
                icon={pass ? 'done' : 'clear'}
                aria-label={`${label}: ${pass ? 'met' : 'not met'}`}
                text={label}
              />
            ))}
          </ul>
        </Disclosure>
      </Panel>
    );
  }

  async function toggleVerified(candidate) {
    const revoke = candidate.verified;
    const caveat =
      !revoke && !candidate.ready
        ? ` They don't meet every criterion yet: ${candidate.checks
            .filter((c) => !c.pass)
            .map((c) => c.label.toLowerCase())
            .join('; ')}.`
        : '';
    const ok = await confirm('Verified badge', `${revoke ? 'Revoke the badge from' : 'Give the badge to'} ${candidate.name}?${caveat}`);
    if (!ok) return;
    try {
      const res = await fetch(`/api/user/verify${revoke ? '/revoke' : ''}/${candidate.id}`, { method: 'PATCH' });
      const json = await res.json();
      if (!res.ok || json.error) throw new Error(json.error || 'Failed to update badge');
      // A refresh may have replaced `data` while the dialog was open, so update
      // the current row by id, then reload; load() aborts any older request.
      const current = data.candidates.find((c) => c.id === candidate.id);
      if (current && includeVerified) current.verified = !revoke;
      else if (current) data.candidates = data.candidates.filter((c) => c !== current);
      render();
      load();
    } catch (error) {
      alert('Error', error.message);
    }
  }
}
