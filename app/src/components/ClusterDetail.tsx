import { useEffect, useState } from 'react';
import { fetchCluster } from '../api';
import type {
  ClusterCard,
  ClusterDetail as ClusterDetailData,
  ClusterMember,
  ClusterMemberDetail,
} from '../types';
import { categoryLabel } from '../types';
import { formatFullDate, formatRelative } from '../lib/format';
import { SkeletonList } from './Skeleton';
import { ArticleFullText } from './ArticleFullText';
import { XEmbed } from './XEmbed';

// Detalhe do cluster: resumo + todos os artigos (fontes) do mesmo fato.
// Cada artigo tem, quando houver texto completo (Etapa 3.8), o botão
// "Ler matéria completa". Não há link para a fonte original (removido na
// Etapa 3.8d, por decisão do Marlon).
export function ClusterDetail({
  cluster,
  onClose,
}: {
  cluster: ClusterCard;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<ClusterDetailData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetchCluster(cluster.id)
      .then((d) => {
        if (alive) setDetail(d);
      })
      .catch((err: Error) => {
        if (alive) setError(err.message);
      });
    return () => {
      alive = false;
    };
  }, [cluster.id]);

  // Normaliza o union ClusterMemberDetail[] | ClusterMember[] para um
  // formato único (o feed traz membros sem excerpt; o detalhe traz com).
  // A anotação explícita evita que o .map sobre o union de arrays infira
  // o parâmetro como interseção.
  const rawArticles: Array<ClusterMember | ClusterMemberDetail> =
    detail?.articles ?? cluster.articles;
  const articles = rawArticles.map((a) => ({
    id: a.id,
    title: a.title,
    url: a.url,
    published_at: a.published_at,
    source: a.source,
    excerpt: 'excerpt' in a ? a.excerpt : null,
    x_post: a.x_post ?? null,
    relevance:
      'relevance_score' in a && typeof a.relevance_score === 'number'
        ? a.relevance_score
        : null,
  }));

  return (
    <div className="detail" role="dialog" aria-modal="true" aria-label={cluster.title}>
      <div className="detail-header">
        <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="Voltar ao feed">
          ← Voltar
        </button>
      </div>
      <div className="card-meta">
        <span className="chip chip-category">{categoryLabel(cluster.primary_category)}</span>
        <span className="relevance">Relevância {cluster.relevance}</span>
        <time dateTime={cluster.published_at ?? undefined}>
          {formatRelative(cluster.published_at)}
        </time>
      </div>
      <h1 className="detail-title">{cluster.title}</h1>
      {(detail?.summary ?? cluster.summary) && (
        <p className="detail-summary">{detail?.summary ?? cluster.summary}</p>
      )}
      {error && (
        <p className="error" role="alert">
          Não foi possível carregar todas as fontes ({error}). Mostrando o que o
          feed já tinha.
        </p>
      )}
      {!detail && !error && <SkeletonList count={2} />}
      <h2 className="detail-subtitle">
        {articles.length} {articles.length === 1 ? 'fonte' : 'fontes'} sobre este fato
      </h2>
      <ul className="detail-list">
        {articles.map((a) => (
          <li key={a.id} className="detail-item">
            <p className="detail-item-title">{a.title}</p>
            <p className="detail-item-meta">
              {a.source.name} · {formatFullDate(a.published_at)}
              {a.relevance !== null ? ` · Relevância ${a.relevance}` : ''}
            </p>
            {a.x_post ? <XEmbed xPost={a.x_post} /> : null}
            <ArticleFullText
              articleId={a.id}
              sourceName={a.source.name}
              publishedAt={a.published_at}
              excerpt={a.excerpt}
              title={a.title}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}
