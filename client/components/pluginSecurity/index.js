import './style.scss';
import alert from 'components/dialogs/alert';
import confirm from 'components/dialogs/confirm';
import prompt from 'components/dialogs/prompt';
import { Badge, Button, Disclosure, Facts, Notice, Panel } from 'components/ui';
import { emptyState } from 'components/ui/empty';
import { skeletonPanels } from 'components/ui/skeleton';
import { downloadFile } from 'lib/helpers';
import { since } from 'lib/relativeTime';
import { claudeLink, reviewPrompt, zipOf } from './claudeReview';

/** What the scanner made of a version. */
const RESULTS = {
  pass: { label: 'Passed', title: 'No high-risk behavior found', icon: 'verified', tone: 'good' },
  review: { label: 'Needs review', title: 'Needs a closer look', icon: 'warning', tone: 'warning' },
  block: { label: 'Blocked', title: 'Dangerous code found', icon: 'warning', tone: 'bad' },
  error: { label: 'Scan failed', title: 'The scan could not finish', icon: 'warning', tone: 'bad' },
};
/** What the scan can't tell. */
const CHECKLIST = [
  'It installs and starts in Acode, and its main feature works.',
  'It uninstalls cleanly: its commands, pages and styles are gone.',
  'The findings and network hosts fit what the description says.',
  'The repository has the source of this version, under the license in plugin.json.',
];
const WASM_CHECK = 'The source of the WebAssembly file is published, because the scan can only check its imports and texts.';

const UNKNOWN_RESULT = { label: 'Unknown', title: 'No result', icon: 'info', tone: undefined };

const SEVERITY_TONES = { critical: 'bad', high: 'bad', medium: 'warning', low: 'info' };

/** Longer lists are folded after this many. */
const VISIBLE_FINDINGS = 5;
const VISIBLE_HOSTS = 12;

const STATUS_LABELS = {
  recorded: 'Scanned on submit',
  publishing: 'Publishing…',
  applied: 'Published automatically',
  pending: 'Waiting for review',
  approving: 'Approving…',
  approved: 'Approved by admin',
  rejected: 'Rejected by admin',
  superseded: 'Replaced by a newer upload',
};

/**
 * Security scans for one plugin. Owners see review status and reasons; admins
 * also see the scanner's evidence and can approve or reject a held update.
 * `onReviewed` has to load the whole page again, because an approved update changes the version of the plugin.
 */
export default function PluginSecurity({ pluginId, isAdmin, onReviewed }) {
  const $root = <div className='panel-list'>{skeletonPanels(2)}</div>;
  load();
  return <div className='plugin-security ui'>{$root}</div>;

  async function load() {
    try {
      const res = await fetch(`/api/plugin/${pluginId}/scans`);
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Could not load scans');
      render(data);
    } catch (error) {
      $root.replaceChildren(<Notice tone='bad' text={error.message} />);
    }
  }

  function render({ pending, scans }) {
    const $rescan = isAdmin ? <RescanButton pluginId={pluginId} label={scans.length ? 'Scan again' : 'Run scan'} onScanned={load} /> : '';
    if (!scans.length) {
      $root.replaceChildren(
        <Panel title='Security scan' controls={$rescan}>
          {emptyState({ icon: 'verified', title: 'No scans yet', text: 'Every new version is scanned when it is uploaded.' })}
        </Panel>,
      );
      return;
    }

    const [latest] = scans;
    // The scan of a held update is shown with the update.
    const showLatest = latest.id !== pending?.id;
    $root.replaceChildren(
      pending ? <PendingUpdate scan={pending} isAdmin={isAdmin} onReviewed={onReviewed} /> : '',
      showLatest ? <LatestScan scan={latest} isAdmin={isAdmin} controls={$rescan} /> : '',
      <Panel title='History' text='The latest scans of this plugin' controls={showLatest ? '' : $rescan}>
        <ul className='scan-history'>
          {scans.map((scan) => (
            <HistoryItem scan={scan} />
          ))}
        </ul>
      </Panel>,
    );
  }
}

function LatestScan({ scan, isAdmin, controls }) {
  const { title, icon, tone } = resultOf(scan);
  return (
    <Panel>
      <div className='scan-result' dataset={{ tone }}>
        <span className={`scan-result-icon icon ${icon}`} aria-hidden='true' />
        <div>
          <h3>{title}</h3>
          <p>{`Version ${scan.version} · scanned ${since(scan.createdAt)}`}</p>
        </div>
        {controls}
      </div>
      {/* Admins see the same in the findings. */}
      {!(isAdmin && scan.findings?.length) && <Reasons reasons={scan.reasons} />}
      {isAdmin && <ScanDetails scan={scan} />}
    </Panel>
  );
}

function HistoryItem({ scan }) {
  const { tone } = resultOf(scan);
  const note = scan.recommendation === 'error' ? scan.reasons[0] : scan.reviewMessage;
  return (
    <li dataset={{ tone }}>
      <strong>{`v${scan.version}`}</strong>
      <span className='scan-history-status'>{scan.kind === 'rescan' ? 'Rescanned by admin' : STATUS_LABELS[scan.status] || scan.status}</span>
      <RecommendationBadge recommendation={scan.recommendation} />
      <time title={scan.createdAt}>{since(scan.createdAt)}</time>
      {note && <p>{note}</p>}
    </li>
  );
}

/** Admin-only: scan the live zip again, e.g. after the scanner or its rules were upgraded. */
function RescanButton({ pluginId, label, onScanned }) {
  const $label = <span>{label}</span>;
  const $button = <Button small={true} icon='refresh' label={$label} onclick={rescan} />;
  return $button;

  async function rescan() {
    $button.disabled = true;
    $label.textContent = 'Scanning…';
    try {
      const res = await fetch(`/api/plugin/${pluginId}/scans`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Scan failed');
      onScanned?.();
    } catch (error) {
      alert('ERROR', error.message);
      $button.disabled = false;
      $label.textContent = label;
    }
  }
}

/** An update that is held for review. */
function PendingUpdate({ scan, isAdmin, onReviewed }) {
  return (
    <Panel
      tone='warning'
      icon='hourglass_empty'
      title={`Version ${scan.version} is waiting for review`}
      text={
        isAdmin
          ? `The scan held this update. Users keep ${scan.previousVersion ? `v${scan.previousVersion}` : 'the live version'} until it is approved.`
          : 'The scan flagged changes in this version. An admin checks it before it reaches users, and you get an email with the result.'
      }
      controls={<RecommendationBadge recommendation={scan.recommendation} />}
    >
      <Reasons reasons={scan.reasons} />
      {isAdmin && <ScanDetails scan={scan} />}
      {isAdmin && <ReviewActions scan={scan} onReviewed={onReviewed} />}
    </Panel>
  );
}

export function ReviewActions({ scan, onReviewed }) {
  const $approve = <Button variant='primary' icon='check_circle' label={`Approve v${scan.version}`} onclick={() => review('approve')} />;
  const $reject = <Button variant='danger' icon='clear' label='Reject' onclick={() => review('reject')} />;
  const $download = <Button icon='download' label='Download zip' onclick={download} />;
  return (
    <div className='scan-actions'>
      {$approve}
      {$reject}
      {$download}
    </div>
  );

  async function download() {
    $download.disabled = true;
    try {
      await downloadFile(`/api/plugin/scans/${scan.id}/zip`);
    } catch (error) {
      // The held update may have been replaced or reviewed since the queue loaded.
      alert('ERROR', error.message, null, true);
      // Not without a connection, because then nothing else would load either.
      if (!(error instanceof TypeError)) onReviewed?.();
    } finally {
      $download.disabled = false;
    }
  }

  async function review(action) {
    let reason = '';
    if (action === 'approve') {
      const ok = await confirm('Approve update', `Approve version ${scan.version}? If the plugin is public, all users get it.`);
      if (!ok) return;
    } else {
      reason = await prompt('Reason for rejection (sent to the developer)', { type: 'textarea' });
      if (reason === null) return;
    }

    $approve.disabled = $reject.disabled = true;
    try {
      const res = await fetch(`/api/plugin/scans/${scan.id}/review`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, reason }),
      });
      const data = await res.json();
      if (!res.ok || data.error) throw new Error(data.error || 'Review failed');
      // Kept, because the page may load again now.
      alert('Done', data.warning ? `${data.message} ${data.warning}` : data.message, null, true);
      onReviewed?.();
    } catch (error) {
      alert('ERROR', error.message, null, true);
      $approve.disabled = $reject.disabled = false;
      // It was refused, so what is shown is probably outdated. Without a connection nothing better can be loaded.
      if (!(error instanceof TypeError)) onReviewed?.();
    }
  }
}

/** Scanner evidence, for admins. */
export function ScanDetails({ scan }) {
  const failed = scan.recommendation === 'error';
  const risk = failed ? 'unknown' : scan.risk || 'none';
  const newFindings = groupFindings(scan.newFindings);
  // New ones are listed first, and only once. The same rule can also match in places that were there before.
  const isNew = new Set((scan.newFindings || []).map(placeOf));
  const findings = groupFindings(scan.findings?.filter((finding) => !isNew.has(placeOf(finding))));
  return (
    <div className='scan-details'>
      <Facts
        items={[
          { name: 'Risk', value: capitalize(risk), tone: failed ? 'bad' : SEVERITY_TONES[risk] },
          { name: 'Findings', value: count(scan.findings), hint: 'Medium severity and above' },
          { name: 'New findings', value: count(scan.newFindings), hint: 'Low severity and above, since the live version' },
          { name: 'Network hosts', value: count(scan.endpoints) },
          ...(scan.scannerVersion ? [{ name: 'Scanner', value: scan.scannerVersion, note: `Rules ${scan.rulesVersion}` }] : []),
        ]}
      />
      {scan.complete === false && <Notice text='The scan is incomplete: some files could not be checked.' />}
      {!!scan.newEndpoints?.length && (
        <Section title='New network hosts' total={scan.newEndpoints.length}>
          <Hosts endpoints={scan.newEndpoints} />
        </Section>
      )}
      {!!newFindings.length && (
        <Section title='New since the live version' total={newFindings.length}>
          <FindingList findings={newFindings} />
        </Section>
      )}
      {!!findings.length && (
        <Section title={newFindings.length ? 'Other findings' : 'Findings'} total={findings.length}>
          <FindingList findings={findings} />
        </Section>
      )}
      {!!scan.capabilities?.length && (
        <Section title='What it can do' total={scan.capabilities.length}>
          <ul className='scan-capabilities'>
            {scan.capabilities.map(({ title, severity, evidence }) => (
              <li className='inset'>
                <div className='scan-line'>
                  <strong>{title}</strong>
                  <SeverityBadge severity={severity} />
                </div>
                {!!evidence?.length && <Codes items={evidence} limit={5} />}
              </li>
            ))}
          </ul>
        </Section>
      )}
      {!!scan.endpoints?.length && (
        <Section title='Network hosts' total={scan.endpoints.length}>
          <Hosts endpoints={scan.endpoints} />
        </Section>
      )}
      <ChangedFiles files={scan.changedFiles} />
      <Disclosure summary='Check before you approve'>
        <p className='scan-checklist-intro'>The scan looks for risky code. It doesn't run the plugin.</p>
        <ul className='scan-checklist'>
          {[...CHECKLIST, ...(scan.shipsWasm ? [WASM_CHECK] : [])].map((text) => (
            <li>{text}</li>
          ))}
        </ul>
      </Disclosure>
      {zipOf(scan) && <ClaudeReview scan={scan} />}
    </div>
  );
}

/** Hands the zip and the results of the scan to Claude Code on the computer of the admin. */
function ClaudeReview({ scan }) {
  const $open = <Button small={true} icon='verified' label='Review with Claude Code' onclick={open} />;
  const $copied = <span>Copy prompt</span>;
  return (
    <div className='scan-claude'>
      <div className='scan-claude-actions'>
        {$open}
        <Button small={true} icon='content_copy' label={$copied} onclick={copy} />
      </div>
      <small>Downloads the zip and opens Claude Code with a prompt. If nothing opens, copy the prompt and paste it there.</small>
    </div>
  );

  async function open() {
    $open.disabled = true;
    try {
      // A link can't carry a file, so the prompt names the downloaded one.
      // Another version may have been uploaded since the page was opened.
      await downloadFile(zipOf(scan), scan.zipSha256);
      window.location.assign(claudeLink(reviewPrompt(scan)));
    } catch (error) {
      alert('ERROR', error.message);
    } finally {
      $open.disabled = false;
    }
  }

  async function copy() {
    try {
      await navigator.clipboard.writeText(reviewPrompt(scan));
      $copied.textContent = 'Copied';
    } catch {
      alert('ERROR', 'Could not copy the prompt.');
    }
  }
}

function Section({ title, total }, children) {
  return (
    <div className='scan-section'>
      <h4>
        {title} <small>{total}</small>
      </h4>
      {children}
    </div>
  );
}

/** One entry per rule, because a rule often matches in many places. */
function groupFindings(findings = []) {
  const groups = new Map();
  for (const finding of findings || []) {
    const key = ruleOf(finding);
    if (!groups.has(key)) groups.set(key, { ...finding, places: [] });
    groups.get(key).places.push(finding);
  }
  return [...groups.values()];
}

function ruleOf({ id, severity, message }) {
  return [id, severity, message].join('|');
}

function placeOf({ file, line, evidence, ...finding }) {
  return [ruleOf(finding), file, line, evidence].join('|');
}

function FindingList({ findings }) {
  return <Folded items={findings} limit={VISIBLE_FINDINGS} className='scan-findings' render={(finding) => <Finding finding={finding} />} />;
}

function Finding({ finding }) {
  return (
    <li className='inset'>
      <div className='scan-line'>
        <strong>{finding.message}</strong>
        <SeverityBadge severity={finding.severity} />
      </div>
      <small className='scan-rule'>{finding.id}</small>
      <Folded items={finding.places} limit={3} className='scan-places' render={(place) => <Place place={place} />} />
    </li>
  );
}

function Place({ place }) {
  const where = place.file && `${place.file}${place.line ? `:${place.line}` : ''}`;
  return (
    <li>
      {place.evidence && <code>{place.evidence}</code>}
      <small>{[where, place.occurrences > 1 && `${place.occurrences} times`].filter(Boolean).join(' · ')}</small>
    </li>
  );
}

function Hosts({ endpoints }) {
  return (
    <Folded
      items={endpoints}
      limit={VISIBLE_HOSTS}
      className='scan-codes'
      render={({ host, tags, example, metadata }) => (
        <li title={example || host}>
          <code>{host}</code>
          {!!tags?.length && <Badge tone='warning' text={tags.join(', ')} />}
          {metadata && <Badge text='Link in plugin.json' />}
        </li>
      )}
    />
  );
}

function ChangedFiles({ files }) {
  const groups = ['added', 'changed', 'removed'].filter((key) => files?.[key]?.length);
  if (!groups.length) return '';
  return (
    <Disclosure summary={`Files: ${groups.map((key) => `${files[key].length} ${key}`).join(', ')}`}>
      {groups.map((key) => (
        <div className='scan-files'>
          <small>{capitalize(key)}</small>
          <Codes items={files[key]} limit={30} />
        </div>
      ))}
    </Disclosure>
  );
}

function Codes({ items, limit }) {
  return (
    <Folded
      items={items}
      limit={limit}
      className='scan-codes'
      render={(item) => (
        <li>
          <code>{item}</code>
        </li>
      )}
    />
  );
}

/** A list with the rest behind "Show more". */
function Folded({ items, limit, className, render }) {
  // One more is not worth a button.
  const visible = items.length <= limit + 1 ? items.length : limit;
  const rest = items.slice(visible);
  return (
    <>
      <ul className={className}>{items.slice(0, visible).map(render)}</ul>
      {!!rest.length && (
        <Disclosure summary={`${rest.length} more`}>
          <ul className={className}>{rest.map(render)}</ul>
        </Disclosure>
      )}
    </>
  );
}

/** The scanner's reasons, such as "New High: Uses the billing bridge [native.in_app_purchase:consume]". */
export function Reasons({ reasons }) {
  if (!reasons?.length) return '';
  return (
    <ul className='scan-reasons'>
      {reasons.map((reason) => {
        const [, text, rule] = reason.match(/^(.*\S)\s*\[([^[\]]+)\]$/s) || [null, reason];
        return (
          <li>
            <span>{text}</span>
            {rule && <code>{rule}</code>}
          </li>
        );
      })}
    </ul>
  );
}

function SeverityBadge({ severity }) {
  return <Badge text={severity || 'unknown'} tone={SEVERITY_TONES[severity]} />;
}

export function RecommendationBadge({ recommendation }) {
  const { label, tone } = resultOf({ recommendation });
  return <Badge text={label} tone={tone} />;
}

function resultOf({ recommendation }) {
  return RESULTS[recommendation] || UNKNOWN_RESULT;
}

function count(list) {
  return (list?.length || 0).toLocaleString();
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}
