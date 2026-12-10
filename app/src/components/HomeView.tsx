import { SponsorBanner } from './SponsorBanner';
import { TorcidaPhoto } from './TorcidaPhoto';

/**
 * Home da aba Feed (3.6e): sem cards de notícias. O espaço liberado vira
 * publicidade — o patrocinador ativo no topo e um segundo espaço abaixo
 * (segundo anunciante, ou espaço reservado neutro). As notícias aparecem
 * logo abaixo, na lista completa do feed. O aviso de não oficial vira
 * uma linha discreta; a versão completa fica no Sobre. A foto da torcida
 * (3.8c, opção A) fecha a home, diretamente acima do "Últimas do Gigante".
 */
export function HomeView() {
  return (
    <div className="home-view">
      <SponsorBanner />
      <SponsorBanner index={1} />
      <p className="disclaimer-line" role="note">
        Projeto independente, sem vínculo oficial com o Vasco.
      </p>
      <TorcidaPhoto />
    </div>
  );
}
