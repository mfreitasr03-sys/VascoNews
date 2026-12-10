import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TorcidaPhoto } from '../components/TorcidaPhoto';
import { HomeView } from '../components/HomeView';

describe('TorcidaPhoto', () => {
  it('exibe a foto com srcset 390/780, lazy-load e legenda', () => {
    render(<TorcidaPhoto />);
    const img = screen.getByRole('img', {
      name: 'Torcida do Vasco no estádio com bandeira',
    });
    expect(img).toHaveAttribute('src', '/torcida-780.webp');
    expect(img).toHaveAttribute(
      'srcset',
      '/torcida-390.webp 390w, /torcida-780.webp 780w',
    );
    expect(img).toHaveAttribute('loading', 'lazy');
    expect(img).toHaveAttribute('decoding', 'async');
    expect(img).toHaveAttribute('width', '780');
    expect(img).toHaveAttribute('height', '519');
    expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
  });

  it('na home, a foto vem depois da linha de aviso, como último filho', () => {
    render(<HomeView />);
    const disclaimer = screen.getByText(
      'Projeto independente, sem vínculo oficial com o Vasco.',
    );
    const caption = screen.getByText('A torcida no estádio');
    expect(
      disclaimer.compareDocumentPosition(caption) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    const figure = caption.closest('figure');
    expect(figure?.parentElement?.lastElementChild).toBe(figure);
  });
});
