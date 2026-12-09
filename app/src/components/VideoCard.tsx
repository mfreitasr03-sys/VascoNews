import { useState } from 'react';
import type { PublicVideo } from '../types';
import { categoryLabel } from '../types';
import { formatRelative, formatVideoDuration } from '../lib/format';

interface Props {
  video: PublicVideo;
  onPlay: (video: PublicVideo) => void;
}

// Card de vídeo (Etapa 3.7): miniatura, duração, canal e data. O nome do
// canal e o link original aparecem sempre. Nada é baixado nem hospedado:
// o play abre o player com o iframe oficial do YouTube e "Ver no
// YouTube" abre o link original.
export function VideoCard({ video, onPlay }: Props) {
  const [imgBroken, setImgBroken] = useState(false);
  const duration = formatVideoDuration(video.duration_seconds);
  const thumb = video.thumbnail_url && !imgBroken ? video.thumbnail_url : null;

  return (
    <article className="card video-card" aria-label={video.title}>
      <button
        type="button"
        className="card-thumb-btn"
        onClick={() => onPlay(video)}
        aria-label={`Assistir: ${video.title}`}
      >
        <span className="video-thumb-wrap">
          {thumb ? (
            <img
              className="card-thumb video-thumb"
              src={thumb}
              alt=""
              loading="lazy"
              onError={() => setImgBroken(true)}
            />
          ) : (
            <span className="card-thumb-fallback" aria-hidden="true">
              <span>{video.channel.name}</span>
            </span>
          )}
          {video.is_live ? (
            <span className="live-badge">Ao vivo</span>
          ) : duration ? (
            <span className="video-duration">{duration}</span>
          ) : null}
          <span className="video-play" aria-hidden="true">
            ▶
          </span>
        </span>
      </button>
      <div className="card-body">
        <div className="card-meta">
          {video.category && (
            <span className="chip chip-category">{categoryLabel(video.category.slug)}</span>
          )}
          <span className="video-channel">{video.channel.name}</span>
          <time dateTime={video.published_at ?? undefined}>
            {formatRelative(video.published_at)}
          </time>
        </div>
        <h2 className="card-title">
          <button type="button" className="card-title-btn" onClick={() => onPlay(video)}>
            {video.title}
          </button>
        </h2>
        {video.description && <p className="card-summary">{video.description}</p>}
        <div className="card-actions">
          <button type="button" className="btn btn-primary" onClick={() => onPlay(video)}>
            Assistir
          </button>
          <a
            className="btn btn-ghost"
            href={video.url}
            target="_blank"
            rel="noopener noreferrer"
          >
            Ver no YouTube
          </a>
        </div>
      </div>
    </article>
  );
}
