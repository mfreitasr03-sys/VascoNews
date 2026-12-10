import { TorcidaPhoto } from './TorcidaPhoto';

/**
 * Home da aba Feed (3.6e): sem cards de notícias. A foto da torcida abre
 * a home, no lugar do card do Sócio Gigante (removido na Etapa 3.8d, por
 * decisão do Marlon). O espaço reservado de publicidade saiu da home na
 * Etapa 3.8e, também por decisão do Marlon — a configuração em sponsors.ts
 * e o componente SponsorBanner seguem intactos (reversível). A linha de
 * aviso também saiu na 3.8e: o único aviso que resta é o tagline do
 * cabeçalho ("Portal independente · não oficial"). As notícias aparecem
 * logo abaixo, na lista completa do feed.
 */
export function HomeView() {
  return (
    <div className="home-view">
      <TorcidaPhoto />
    </div>
  );
}
