import type { PublicVideo } from '../types';
import { formatRelative } from '../lib/format';

interface Props {
  video: PublicVideo;
  onClose: () => void;
}

// Player da Etapa 3.7: só o iframe oficial do YouTube (embed_url do
// backend). Nada é baixado, cortado ou hospedado: o vídeo continua no
// YouTube e o link original está sempre visível. Quando o canal não
// permite incorporação (embed_allowed === false), não há iframe: só a
// miniatura e o botão "Abrir no YouTube". embed_allowed null (só RSS,
// sem enriquecimento via Data API) é tratado como permitido — o
// embed_url existe de qualquer forma. Se o embed for bloqueado no
// navegador, o botão "Abrir no YouTube" (sempre visível) é a saída.
export function VideoPlayer({ video, onClose }: Props) {
  const canEmbed = video.embed_allowed !== false;

  return (
    <section className="video-player" aria-label={`Assistindo: ${video.title}`}>
      {canEmbed ? (
        <div className="video-player-frame">
          <iframe
            src={video.embed_url}
            title={video.title}
            allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture; web-share"
            allowFullScreen
          />
        </div>
      ) : (
        <div className="video-player-blocked">
          {video.thumbnail_url ? (
            <img className="card-thumb video-thumb" src={video.thumbnail_url} alt="" />
          ) : null}
          <p>Este vídeo não permite incorporação — assista no YouTube.</p>
        </div>
      )}
      <div className="video-player-body">
        <h2 className="video-player-title">{video.title}</h2>
        <p className="video-player-meta">
          {video.channel.name}
          {video.published_at ? ` · ${formatRelative(video.published_at)}` : ''}
          {video.is_live ? ' · Ao vivo' : ''}
        </p>
        <div className="card-actions">
          <a
            className="btn btn-primary"
            href={video.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Abrir no YouTube
          </a>
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            Fechar player
          </button>
        </div>
        {canEmbed && (
          <p className="page-note">
            Se o vídeo não carregar aqui, abra no YouTube pelo botão acima.
          </p>
        )}
      </div>
    </section>
  );
}
