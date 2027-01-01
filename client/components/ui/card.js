import { convertInrToUsd, formatCompactNumber, formatCompactUsd, formatExactNumber, formatExactUsd } from 'lib/formatNumber';

/**
 * A number with its title.
 * @param {object} props
 * @param {string} props.title
 * @param {number} [props.value]
 * @param {boolean} [props.currency] The value is an amount in INR
 * @param {number | null} [props.usdRate]
 * @param {string} props.icon
 * @param {string} [props.note]
 * @param {{ count: number, previous: number }} [props.trend] Shown as the change from the period before
 * @param {string} [props.text] For values that are not a plain number, such as an unknown amount
 * @param {'good' | 'info' | 'warning' | 'bad'} [props.tone] Colors the border
 * @param {string} [props.tab] Opens this admin tab
 * @param {string} [props.href] Opens this page
 * @param {() => void} [props.onclick]
 * @param {boolean} [props.pressed] For cards that filter a list
 */
export default function Card({
  title,
  value,
  currency = false,
  usdRate = null,
  icon,
  note,
  trend,
  text,
  tone,
  tab,
  href = tab && `/admin?tab=${tab}`,
  onclick,
  pressed,
}) {
  const compactValue = formatCompactNumber(value, { currency });
  const exactValue = formatExactNumber(value, { currency });
  const usdValue = currency ? convertInrToUsd(value, usdRate) : null;
  const compactUsdValue = usdValue === null ? null : formatCompactUsd(usdValue);
  const exactUsdValue = usdValue === null ? null : formatExactUsd(usdValue);
  const tooltip = exactUsdValue ? `${title}: ${exactValue} (≈ ${exactUsdValue} USD)` : `${title}: ${exactValue}`;
  const change = trend && describeTrend(trend);
  const content = [
    <span className='card-header'>
      <span className='title'>{title}</span>
      <span className={`card-icon icon ${icon}`} aria-hidden='true' />
    </span>,
    <span className='content card-values' title={text === undefined ? tooltip : `${title}: ${text}`}>
      <span className={`primary-value${text === undefined ? '' : ' primary-text'}`}>{text ?? compactValue}</span>
      {compactUsdValue && <span className='secondary-currency'>≈ {compactUsdValue}</span>}
      {change && (
        <span className={`card-trend ${change.direction}`} title='Compared with the same number of days before'>
          {change.text}
        </span>
      )}
      {note && <span className='secondary-currency'>{note}</span>}
    </span>,
  ];
  if (href) {
    const link = (
      <a className='card' href={href}>
        {content}
      </a>
    );
    if (tab) link.dataset.openTab = tab;
    if (tone) link.dataset.tone = tone;
    return link;
  }
  if (onclick) {
    const button = (
      <button type='button' className='card' onclick={onclick}>
        {content}
      </button>
    );
    if (tone) button.dataset.tone = tone;
    if (pressed !== undefined) button.setAttribute('aria-pressed', String(pressed));
    return button;
  }
  return (
    <div className='card' data-tone={tone}>
      {content}
    </div>
  );
}

/** Without anything to compare with, a percentage means nothing. */
export function describeTrend({ count, previous }) {
  // Neither does one of a loss.
  if (!(previous > 0)) return null;
  const percent = Math.round(((count - previous) / previous) * 100);
  if (!percent) return { direction: 'same', text: 'No change' };
  return percent > 0 ? { direction: 'up', text: `▲ ${percent.toLocaleString()}%` } : { direction: 'down', text: `▼ ${-percent}%` };
}
