import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TorcidaPhoto } from '../components/TorcidaPhoto';
import { HomeView } from '../components/HomeView';

describe('TorcidaPhoto', () => {
  it('exibe a foto com srcset 390/780, carregamento imediato (eager) e legenda', () => {
    render(<TorcidaPhoto />);
    const img = screen.getByRole('img', {
      name: 'Torcida do Vasco no estádio com bandeira',
    });
    expect(img).toHaveAttribute('src', '/torcida-780.webp');
    expect(img).toHaveAttribute(
      'srcset',
      '/torcida-390.webp 390w, /torcida-780.webp 780w',
    );
    expect(img).toHaveAttribute('loading', 'eager');
    expect(img).toHaveAttribute('decoding', 'async');
    expect(img).toHaveAttribute('width', '780');
    expect(img).toHaveAttribute('height', '519');
    expect(screen.getByText('A torcida no estádio')).toBeInTheDocument();
  });

  it('na home, a foto abre a home sozinha — sem publicidade e sem linha de aviso', () => {
    render(<HomeView />);
    const caption = screen.getByText('A torcida no estádio');
    const figure = caption.closest('figure');
    if (!figure) throw new Error('figura da foto não encontrada');
    expect(figure?.parentElement?.firstElementChild).toBe(figure);
    // Etapa 3.8e: o espaço reservado de publicidade e a linha de aviso
    // saíram da home — só a foto permanece.
    expect(screen.queryByText('Espaço reservado')).not.toBeInTheDocument();
    expect(screen.queryByText('Publicidade')).not.toBeInTheDocument();
    expect(
      screen.queryByText('Projeto independente, sem vínculo oficial com o Vasco.'),
    ).not.toBeInTheDocument();
  });

  it('na home, o card do Sócio Gigante não é mais renderizado', () => {
    render(<HomeView />);
    expect(
      screen.queryByRole('link', { name: 'QUERO SER SÓCIO' }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('SEJA SÓCIO')).not.toBeInTheDocument();
  });
});
