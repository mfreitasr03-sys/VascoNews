import { describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { FilterMenu } from '../components/FilterMenu';

function renderMenu(onSelect = vi.fn()) {
  render(
    <FilterMenu label="Filtros" activeLabel="Todas">
      <div role="group" aria-label="Filtrar por categoria">
        <button type="button" onClick={() => onSelect('jogo')}>
          Jogo
        </button>
        <button type="button" onClick={() => onSelect('base')}>
          Base
        </button>
      </div>
    </FilterMenu>,
  );
  return { onSelect };
}

describe('FilterMenu', () => {
  it('começa fechado: as tags não ficam soltas na página', () => {
    renderMenu();
    expect(screen.getByRole('button', { name: 'Filtros' })).toBeInTheDocument();
    expect(screen.getByText('Todas')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Jogo' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Base' })).not.toBeInTheDocument();
  });

  it('abre o painel ao tocar no hambúrguer e aplica a tag ao tocar nela', () => {
    const { onSelect } = renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Filtros' }));
    expect(screen.getByRole('button', { name: 'Jogo' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Jogo' }));
    expect(onSelect).toHaveBeenCalledWith('jogo');
    expect(screen.queryByRole('button', { name: 'Jogo' })).not.toBeInTheDocument();
  });

  it('fecha com Escape e ao tocar fora do menu', () => {
    renderMenu();
    fireEvent.click(screen.getByRole('button', { name: 'Filtros' }));
    expect(screen.getByRole('button', { name: 'Jogo' })).toBeInTheDocument();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Jogo' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Filtros' }));
    expect(screen.getByRole('button', { name: 'Base' })).toBeInTheDocument();
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole('button', { name: 'Base' })).not.toBeInTheDocument();
  });
});
