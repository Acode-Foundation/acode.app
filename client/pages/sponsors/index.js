import './style.scss';
import { fetchSponsorMix } from 'lib/sponsors';
import getSponsorTiers, { TIER_ORDER } from 'lib/sponsorTiers';
import { safeSponsorWebsite } from '../../../shared/sponsorWebsite';

export default async function Sponsors() {
  const sponsors = await fetchSponsors();
  const { tiers } = await getSponsorTiers();
  const allSponsorsExpired = sponsors.length > 0 && sponsors.every((sponsor) => sponsor.expired);

  return (
    <section id='sponsors-page'>
      <div className='sponsors-hero'>
        <h1>
          {allSponsorsExpired ? 'Previous ' : 'Our '}
          <span className='highlight'>Sponsors</span>
        </h1>
        <p className='subtitle'>
          {allSponsorsExpired ? 'These people and companies previously supported ' : 'These people and companies support '}
          <span className='highlight'>Acode</span>.
        </p>
      </div>

      <div className='sponsors-grid-section'>
        {sponsors.length === 0 ? (
          <p className='empty-state'>Be the first to sponsor Acode!</p>
        ) : (
          TIER_ORDER.map((tier) => {
            const tierSponsors = sponsors.filter((s) => s.tier === tier);
            const tierInfo = tiers[tier];
            if (!tierInfo) return null;
            return (
              <div className='sponsor-tier-section' key={tier}>
                <div className='tier-heading'>
                  <span className={`tier-icon tier-icon-${tier}`} />
                  {tierInfo.label}
                </div>
                {tierSponsors.length === 0 ? (
                  <p className='empty-state'>Be the first {tierInfo.label} Sponsor!</p>
                ) : (
                  <div className='sponsors-grid'>{tierSponsors.map(renderSponsorCard)}</div>
                )}
              </div>
            );
          })
        )}
      </div>
      <div className='sponsor-cta'>
        <div className='card-head'>
          <h2>Support Acode</h2>
          <p>Sponsorships keep Acode free and open source. Sponsors are listed on this page.</p>
        </div>
        <a href='/become-sponsor' className='btn-become-sponsor'>
          Become a sponsor
          <span className='icon chevron_right' aria-hidden='true' />
        </a>
      </div>
    </section>
  );
}

function renderSponsorCard(sponsor) {
  const { id, name, tier, tagline, website, image, expired } = sponsor;
  const initials = name
    .split(/\s+/)
    .map((w) => w[0])
    .join('')
    .slice(0, 2)
    .toUpperCase();

  const hasImage = ['gold', 'platinum', 'titanium'].includes(tier);
  const hasWebsite = ['silver', 'gold', 'platinum', 'titanium'].includes(tier);
  const websiteUrl = safeSponsorWebsite(website);

  return (
    <div key={id} className={`sponsor-card sponsor-card-${tier}${expired ? ' sponsor-card-expired' : ''}`}>
      {expired && <span className='previous-sponsor-badge'>Previous</span>}
      {hasImage && (
        <div className='sponsor-avatar'>
          {image ? <img src={`/sponsor/image/${image}`} alt={name} loading='lazy' /> : <span className='avatar-fallback'>{initials}</span>}
        </div>
      )}
      <div className='sponsor-info'>
        {hasWebsite && websiteUrl ? (
          <a href={websiteUrl} target='_blank' rel='noopener' className='sponsor-name sponsor-name-link'>
            {name}
          </a>
        ) : (
          <span className='sponsor-name'>{name}</span>
        )}
        {tagline && ['platinum', 'titanium'].includes(tier) && <p className='sponsor-tagline'>{tagline}</p>}
        {hasWebsite && websiteUrl && (
          <a href={websiteUrl} target='_blank' rel='noopener' className='sponsor-website'>
            <span className='icon link' /> {website.replace(/^https?:\/\//, '')}
          </a>
        )}
      </div>
    </div>
  );
}

async function fetchSponsors() {
  return fetchSponsorMix({ expiredLimit: 12 });
}
