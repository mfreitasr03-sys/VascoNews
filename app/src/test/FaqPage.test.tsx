import { describe, expect, it, beforeEach, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { FaqPage, EDITORIAL_POLICY_URL } from '../pages/FaqPage';
import { SettingsPage } from '../pages/SettingsPage';

const QUESTIONS = [
  'O Vasco News produz todas as notícias que publica?',
  'O Vasco News pode republicar matérias completas de outros sites?',
  'Como o Vasco News identifica a origem das notícias?',
  'E se um veículo ou autor solicitar a retirada de uma notícia?',
  'Como solicitar a retirada de uma publicação?',
];

describe('FaqPage', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  it('mostra as 5 perguntas e respostas e o link da política', () => {
    render(<FaqPage onBack={() => {}} />);
    expect(
      screen.getByRole('heading', { name: 'Perguntas frequentes' }),
    ).toBeInTheDocument();
    // Etapa 3.8e: o aviso (Disclaimer) saiu da FAQ — as perguntas e
    // respostas continuam intactas.
    expect(
      screen.queryByText(/Projeto independente, sem vínculo oficial/),
    ).not.toBeInTheDocument();
    for (const question of QUESTIONS) {
      expect(screen.getByRole('heading', { name: question })).toBeInTheDocument();
    }
    expect(
      screen.getByText(/trabalha com curadoria de informações/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/providenciaremos sua remoção imediata/),
    ).toBeInTheDocument();
    // Pendência do canal de contato: nenhum endereço inventado.
    expect(
      screen.getByText(
        'Os canais oficiais de contato para retirada ainda não foram definidos.',
      ),
    ).toBeInTheDocument();
    const policyLink = screen.getByRole('link', {
      name: 'Política editorial e de republicação',
    });
    expect(policyLink).toHaveAttribute('href', EDITORIAL_POLICY_URL);
    expect(EDITORIAL_POLICY_URL).toContain('POLITICA-EDITORIAL.md');
  });

  it('o botão Voltar chama onBack', () => {
    let back = false;
    render(<FaqPage onBack={() => { back = true; }} />);
    fireEvent.click(screen.getByRole('button', { name: /Voltar/ }));
    expect(back).toBe(true);
  });

  it('a Config abre a FAQ pelo Sobre e volta', () => {
    render(<SettingsPage theme="dark" onThemeChange={() => {}} />);
    expect(screen.getByRole('heading', { name: 'Sobre' })).toBeInTheDocument();
    fireEvent.click(
      screen.getByRole('button', { name: 'Perguntas frequentes' }),
    );
    expect(
      screen.getByRole('heading', { name: 'Perguntas frequentes' }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole('heading', { name: 'Alertas por tema' }),
    ).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Voltar/ }));
    expect(
      screen.getByRole('heading', { name: 'Alertas por tema' }),
    ).toBeInTheDocument();
  });
});
