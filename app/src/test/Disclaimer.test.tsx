import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Disclaimer } from '../components/Disclaimer';

describe('Disclaimer', () => {
  it('diz que o portal exibe a matéria completa, com crédito à fonte, sem link para a fonte original', () => {
    render(<Disclaimer />);
    expect(
      screen.getByText(
        'Projeto independente, sem vínculo oficial com o Club de Regatas Vasco da Gama. Exibimos a matéria completa, com crédito à fonte.',
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText(/link para a fonte original/)).not.toBeInTheDocument();
  });
});
