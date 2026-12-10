/**
 * Faixa fotográfica da torcida (3.8c, opção A; 3.8d: topo da home): foto
 * editorial da torcida no estádio, no lugar do card do Sócio Gigante,
 * acima do espaço reservado e do "Últimas do Gigante". A cruz faz parte
 * da cena e não é recortada como logo. WebP otimizado com srcset 390/780
 * e carregamento imediato (eager), pois a foto está acima da dobra; o
 * cache PWA de imagens (7 dias) baixa a foto uma só vez.
 */
export function TorcidaPhoto() {
  return (
    <figure className="torcida-photo">
      <img
        src="/torcida-780.webp"
        srcSet="/torcida-390.webp 390w, /torcida-780.webp 780w"
        sizes="(max-width: 480px) 100vw, 608px"
        width={780}
        height={519}
        loading="eager"
        decoding="async"
        alt="Torcida do Vasco no estádio com bandeira"
      />
      <figcaption>A torcida no estádio</figcaption>
    </figure>
  );
}
