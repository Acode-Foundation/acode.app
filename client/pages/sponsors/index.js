import './style.scss';
import { fetchSponsorMix, sponsorInitials } from 'lib/sponsors';
import getSponsorTiers, { TIER_ORDER } from 'lib/sponsorTiers';
import { safeSponsorWebsite } from '../../../shared/sponsorWebsite';

// What each tier shows, as promised where it is sold.
const WITH_LOGO = ['gold', 'platinum', 'titanium'];
const WITH_WEBSITE = ['silver', ...WITH_LOGO];
const WITH_TAGLINE = ['platinum', 'titanium'];

export default async function Sponsors() {
  const [sponsors, { tiers, symbol }] = await Promise.all([fetchSponsorMix({ expiredLimit: 12 }), getSponsorTiers()]);
  const active = sponsors.filter((sponsor) => !sponsor.expired);
  const previous = sponsors.filter((sponsor) => sponsor.expired);
  const known = TIER_ORDER.filter((tier) => tiers[tier]);

  return (
    <section id='sponsors-page'>
      <div className='page-head'>
        <h1>Our sponsors</h1>
        <p>{active.length ? 'These people and companies support Acode.' : 'Support Acode and see your name here.'}</p>
      </div>

      {known
        .filter((tier) => active.some((sponsor) => sponsor.tier === tier))
        .map((tier) => (
          <div className='sponsor-group'>
            <h2>
              <TierDot tier={tier} />
              {tiers[tier].label}
            </h2>
            <div className={`sponsors-grid ${WITH_LOGO.includes(tier) ? 'with-logos' : ''}`}>
              {active
                .filter((sponsor) => sponsor.tier === tier)
                .map((sponsor) => (
                  <SponsorCard {...sponsor} />
                ))}
            </div>
          </div>
        ))}

      {previous.length > 0 && (
        <div className='sponsor-group'>
          <h2>Previous sponsors</h2>
          <div className='sponsors-grid'>
            {previous.map((sponsor) => (
              <PreviousSponsor {...sponsor} label={tiers[sponsor.tier]?.label || ''} />
            ))}
          </div>
        </div>
      )}

      <div className='sponsor-cta'>
        <div className='card-head'>
          <h2>Become a sponsor</h2>
          <p>Pick a tier to keep Acode free and open source, and get listed on this page.</p>
        </div>
        <ul className='tiers'>
          {known.map((tier) => (
            <li>
              <a href={`/become-sponsor?tier=${tier}`} title={tiers[tier].description || ''}>
                <span className='tier-name'>
                  <TierDot tier={tier} />
                  {tiers[tier].label}
                </span>
                <span className='tier-price'>{`${symbol}${String(tiers[tier].price).replace(/\.00$/, '')}`}</span>
              </a>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

function TierDot({ tier }) {
  return <span className={`tier-dot tier-${tier}`} aria-hidden='true' />;
}

function SponsorCard({ name, tier, tagline, website, image }) {
  const url = WITH_WEBSITE.includes(tier) && safeSponsorWebsite(website);
  return (
    <div className={`sponsor-card sponsor-card-${tier}`}>
      {WITH_LOGO.includes(tier) && <Logo name={name} image={image} />}
      <SponsorName name={name} url={url} />
      {tagline && WITH_TAGLINE.includes(tier) && <p>{tagline}</p>}
      {url && <p className='sponsor-website'>{website.replace(/^https?:\/\/(www\.)?|\/$/gi, '')}</p>}
    </div>
  );
}

function PreviousSponsor({ name, tier, website, label }) {
  return (
    <div className='sponsor-card is-previous'>
      <SponsorName name={name} url={WITH_WEBSITE.includes(tier) && safeSponsorWebsite(website)} />
      {label && <p>{label}</p>}
    </div>
  );
}

function SponsorName({ name, url }) {
  if (!url) return <span className='sponsor-name'>{name}</span>;
  return (
    <a href={url} target='_blank' rel='noopener' className='sponsor-name'>
      {name}
    </a>
  );
}

function Logo({ name, image }) {
  if (image) return <img className='sponsor-logo' src={`/sponsor/image/${image}`} alt='' loading='lazy' />;
  const initials = sponsorInitials(name);
  return (
    <span className='sponsor-logo' aria-hidden='true'>
      {initials}
    </span>
  );
}
