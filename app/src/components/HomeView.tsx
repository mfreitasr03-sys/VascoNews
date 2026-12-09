import { SponsorBanner } from './SponsorBanner';

/**
 * Home da aba Feed (3.6e): sem cards de notícias. O espaço liberado vira
 * publicidade — o patrocinador ativo no topo e um segundo espaço abaixo
 * (segundo anunciante, ou espaço reservado neutro). As notícias ficam só
 * no feed completo, aberto pelo botão abaixo. O aviso de não oficial vira
 * uma linha discreta; a versão completa fica no Sobre.
 */
export function HomeView({ onOpenFeed }: { onOpenFeed: () => void }) {
  return (
    <div className="home-view">
      <SponsorBanner />
      <SponsorBanner index={1} />
      <button
        type="button"
        className="btn btn-primary home-feed-cta"
        onClick={onOpenFeed}
      >
        Ver feed completo
      </button>
      <p className="disclaimer-line" role="note">
        Projeto independente, sem vínculo oficial com o Vasco.
      </p>
    </div>
  );
}
