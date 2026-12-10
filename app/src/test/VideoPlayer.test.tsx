import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { VideoPlayer } from '../components/VideoPlayer';
import type { PublicVideo } from '../types';
import { sampleVideo } from './videos.test';

function video(over: Partial<PublicVideo> = {}): PublicVideo {
  return { ...sampleVideo, ...over };
}

describe('VideoPlayer', () => {
  it('renderiza o iframe oficial do YouTube quando o embed é permitido', () => {
    render(<VideoPlayer video={video()} onClose={() => {}} />);
    const frame = document.querySelector('iframe');
    expect(frame).toHaveAttribute('src', 'https://www.youtube.com/embed/abcdefghijk');
    expect(frame).toHaveAttribute('title', 'Vasco vence clássico nos pênaltis');
    expect(screen.getByText(/Vasco TV/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Abrir no YouTube' })).toHaveAttribute(
      'href',
      'https://www.youtube.com/watch?v=abcdefghijk',
    );
  });

  it('sem embed permitido, não renderiza iframe e indica abrir no YouTube', () => {
    render(<VideoPlayer video={video({ embed_allowed: false })} onClose={() => {}} />);
    expect(document.querySelector('iframe')).not.toBeInTheDocument();
    expect(screen.getByText(/não permite incorporação/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Abrir no YouTube' })).toBeInTheDocument();
  });

  it('o botão Fechar player chama onClose', () => {
    const onClose = vi.fn();
    render(<VideoPlayer video={video()} onClose={onClose} />);
    fireEvent.click(screen.getByRole('button', { name: 'Fechar player' }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
