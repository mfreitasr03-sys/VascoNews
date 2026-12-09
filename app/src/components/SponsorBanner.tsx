import { getActiveSponsor, TODO_SOCIO_LINK, type Sponsor } from '../config/sponsors';

function SponsorAd({ sponsor }: { sponsor: Sponsor }) {
  // Enquanto o link real não for confirmado, o botão fica desativado em
  // vez de apontar para uma URL inventada.
  const linkReady = sponsor.ctaLink !== TODO_SOCIO_LINK;
  return (
    <section
      className="sponsor-banner"
      aria-label={`Publicidade: ${sponsor.title} ${sponsor.titleAccent ?? ''}`.trim()}
    >
      <span className="sponsor-label">Publicidade</span>
      <h1 className="sponsor-title">
        {sponsor.title}{' '}
        {sponsor.titleAccent && (
          <span className="sponsor-title-accent">{sponsor.titleAccent}</span>
        )}
      </h1>
      <p className="sponsor-sub">{sponsor.subtitle}</p>
      {linkReady ? (
        <a
          className="btn btn-primary sponsor-cta"
          href={sponsor.ctaLink}
          target="_blank"
          rel="noopener noreferrer"
        >
          {sponsor.ctaLabel}
        </a>
      ) : (
        <button
          type="button"
          className="btn btn-primary sponsor-cta"
          disabled
          title="Link do Sócio Torcedor aguardando confirmação"
        >
          {sponsor.ctaLabel}
        </button>
      )}
    </section>
  );
}

/** Hero do feed (3.6a) — volta a aparecer quando não há patrocinador ativo. */
function HeroFallback() {
  return (
    <section className="hero" aria-label="Últimas do Gigante">
      <span className="hero-mark" aria-hidden="true">
        VN
      </span>
      <h1 className="hero-title">
        Últimas do <span className="hero-accent">Gigante</span>
      </h1>
      <p className="hero-sub">Agregador independente · não oficial</p>
    </section>
  );
}

/**
 * Espaço de patrocínio no lugar do hero (3.6d, só na aba Feed).
 * Mostra o primeiro patrocinador ativo de `SPONSORS`; sem patrocinador
 * ativo, volta o hero atual.
 */
export function SponsorBanner() {
  const sponsor = getActiveSponsor();
  if (!sponsor) return <HeroFallback />;
  return <SponsorAd sponsor={sponsor} />;
}
