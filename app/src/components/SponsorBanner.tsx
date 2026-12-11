import { getActiveSponsorAt, type Sponsor } from '../config/sponsors';

function SponsorAd({ sponsor }: { sponsor: Sponsor }) {
  // Sem link (string vazia), o botão fica desativado em vez de apontar
  // para uma URL inventada.
  const linkReady = sponsor.ctaLink !== '';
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
          title="Link do patrocinador indisponível"
        >
          {sponsor.ctaLabel}
        </button>
      )}
    </section>
  );
}

/** Hero do feed (3.6a, logo final 3.6c) — volta a aparecer quando não há
 * patrocinador ativo. */
function HeroFallback() {
  return (
    <section className="hero" aria-label="Últimas do Gigante">
      <img className="hero-logo" src="/logo.svg" alt="Vasco365 — Portal independente" />
      <h1 className="hero-title">
        Últimas do <span className="hero-accent">Gigante</span>
      </h1>
      <p className="hero-sub">365 dias ligado no Vascão · Portal independente · não oficial</p>
    </section>
  );
}

/**
 * Espaço reservado neutro (3.6e): segundo espaço da home quando não há
 * segundo anunciante ativo. Sem copy de patrocinador, sem botão — só o
 * selo "Publicidade" e a marcação de reserva.
 */
function ReservedSlot() {
  return (
    <section
      className="sponsor-banner sponsor-reserved"
      aria-label="Espaço publicitário reservado"
    >
      <span className="sponsor-label">Publicidade</span>
      <p className="sponsor-reserved-text">Espaço reservado</p>
    </section>
  );
}

/**
 * Espaço de patrocínio (3.6d, só na aba Feed; 3.6e: segundo espaço na home).
 * `index` é o N-ésimo patrocinador ativo (0 = primeiro). Sem patrocinador
 * nesse índice, o primeiro espaço volta o hero; os demais mostram o
 * espaço reservado neutro.
 */
export function SponsorBanner({ index = 0 }: { index?: number }) {
  const sponsor = getActiveSponsorAt(index);
  if (!sponsor) return index === 0 ? <HeroFallback /> : <ReservedSlot />;
  return <SponsorAd sponsor={sponsor} />;
}
