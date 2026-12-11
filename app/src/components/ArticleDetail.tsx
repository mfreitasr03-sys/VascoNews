import type { PublicArticle } from '../types';
import { categoryLabel } from '../types';
import { formatRelative } from '../lib/format';
import { ArticleFullText } from './ArticleFullText';
import { XEmbed } from './XEmbed';

// Detalhe de um artigo avulso (a partir da busca, Etapa 3.8b): a busca
// devolve artigos, não clusters — e o contrato da API não liga artigo a
// cluster (PublicArticle não tem cluster_id). Por isso o detalhe aqui é
// do artigo em si, reutilizando o ArticleFullText da Etapa 3.8: com
// full_text, o botão "Ler matéria completa"; sem ele, o fallback
// "Texto completo não disponível para esta matéria." + trecho.
// Isso cobre também artigos sem cluster (ex.: sem full_text, fora do
// /feed), que o detalhe de cluster nunca alcançaria.
export function ArticleDetail({
  article,
  onClose,
}: {
  article: PublicArticle;
  onClose: () => void;
}) {
  return (
    <div className="detail" role="dialog" aria-modal="true" aria-label={article.title}>
      <div className="detail-header">
        <button type="button" className="btn btn-ghost" onClick={onClose} aria-label="Voltar à busca">
          ← Voltar
        </button>
      </div>
      <div className="card-meta">
        <span className="chip chip-category">
          {categoryLabel(article.category?.slug)}
        </span>
        {article.relevance_score !== undefined ? (
          <span className="relevance">Relevância {article.relevance_score}</span>
        ) : null}
        <time dateTime={article.published_at ?? undefined}>
          {formatRelative(article.published_at)}
        </time>
      </div>
      <h1 className="detail-title">{article.title}</h1>
      <p className="detail-item-meta">{article.source.name}</p>
      {article.x_post ? <XEmbed xPost={article.x_post} /> : null}
      <ArticleFullText
        articleId={article.id}
        sourceName={article.source.name}
        publishedAt={article.published_at}
        excerpt={article.excerpt}
        title={article.title}
      />
    </div>
  );
}
