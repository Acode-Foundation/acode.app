import { convertInrToUsd, formatCompactNumber, formatCompactUsd, formatExactNumber, formatExactUsd } from 'lib/formatNumber';

export default function Card({ title, value, currency = false, usdRate = null, icon, note }) {
  const compactValue = formatCompactNumber(value, { currency });
  const exactValue = formatExactNumber(value, { currency });
  const usdValue = currency ? convertInrToUsd(value, usdRate) : null;
  const compactUsdValue = usdValue === null ? null : formatCompactUsd(usdValue);
  const exactUsdValue = usdValue === null ? null : formatExactUsd(usdValue);
  const tooltip = exactUsdValue ? `${title}: ${exactValue} (≈ ${exactUsdValue} USD)` : `${title}: ${exactValue}`;
  return (
    <div className='card'>
      <div className='card-header'>
        <span className='title'>{title}</span>
        <span className={`card-icon icon ${icon}`} aria-hidden='true' />
      </div>
      <span className='content card-values' title={tooltip}>
        <span className='primary-value'>{compactValue}</span>
        {compactUsdValue && <span className='secondary-currency'>≈ {compactUsdValue}</span>}
        {note && <span className='secondary-currency'>{note}</span>}
      </span>
    </div>
  );
}
