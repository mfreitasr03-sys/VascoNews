import { SponsorBanner } from './SponsorBanner';
import { TorcidaPhoto } from './TorcidaPhoto';

/**
 * Home da aba Feed (3.6e): sem cards de notícias. A foto da torcida abre
 * a home, no lugar do card do Sócio Gigante (removido na Etapa 3.8d, por
 * decisão do Marlon); abaixo dela fica o espaço reservado de publicidade.
 * A configuração em sponsors.ts e o componente SponsorBanner seguem
 * intactos — só a renderização do Sócio Gigante saiu daqui. As notícias
 * aparecem logo abaixo, na lista completa do feed. O aviso de não oficial
 * vira uma linha discreta; a versão completa fica no Sobre.
 */
export function HomeView() {
  return (
    <div className="home-view">
      <TorcidaPhoto />
      <SponsorBanner index={1} />
      <p className="disclaimer-line" role="note">
        Projeto independente, sem vínculo oficial com o Vasco.
      </p>
    </div>
  );
}
