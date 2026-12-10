import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { VideoCard } from '../components/VideoCard';
import type { PublicVideo } from '../types';
import { sampleVideo } from './videos.test';

function video(over: Partial<PublicVideo> = {}): PublicVideo {
  return { ...sampleVideo, ...over };
}

describe('VideoCard', () => {
  it('mostra título, duração, canal, data e link original', () => {
    const { container } = render(<VideoCard video={video()} onPlay={() => {}} />);
    expect(screen.getByText('Vasco vence clássico nos pênaltis')).toBeInTheDocument();
    expect(screen.getByText('Vasco TV')).toBeInTheDocument();
    expect(screen.getByText('12:34')).toBeInTheDocument();
    expect(container.querySelector('time')).toHaveAttribute(
      'dateTime',
      '2026-12-08T10:00:00.000Z',
    );
    expect(screen.getByRole('link', { name: 'Ver no YouTube' })).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=abcdefghijk',
    );
  });

  it('mostra selo Ao vivo e esconde a duração quando for live', () => {
    render(
      <VideoCard video={video({ is_live: true, duration_seconds: null })} onPlay={() => {}} />,
    );
    expect(screen.getByText('Ao vivo')).toBeInTheDocument();
    expect(screen.queryByText('12:34')).not.toBeInTheDocument();
  });

  it('chama onPlay ao clicar no título', () => {
    const onPlay = vi.fn();
    render(<VideoCard video={video()} onPlay={onPlay} />);
    fireEvent.click(screen.getByRole('button', { name: 'Vasco vence clássico nos pênaltis' }));
    expect(onPlay).toHaveBeenCalledWith(expect.objectContaining({ video_id: 'abcdefghijk' }));
  });

  it('sem miniatura, mostra o nome do canal no lugar da imagem', () => {
    render(<VideoCard video={video({ thumbnail_url: null })} onPlay={() => {}} />);
    expect(screen.getAllByText('Vasco TV').length).toBeGreaterThan(0);
  });
});
