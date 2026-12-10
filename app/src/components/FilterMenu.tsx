import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';

// Menu de filtros (hambúrguer): as tags vivem dentro do menu, nunca
// soltas na página. Reutilizado no Feed e nos Vídeos (organização dos
// cards pedida por Marlon, 2026-12-09): o botão ☰ fica ao lado do título
// da seção e o filtro ativo continua indicado no próprio botão.
interface Props {
  /** Rótulo acessível do botão (ex.: "Filtros"). */
  label: string;
  /** Indicação compacta do filtro ativo (ex.: "Todas", "Vasco TV"). */
  activeLabel: string;
  children: ReactNode;
}

export function FilterMenu({ label, activeLabel, children }: Props) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  // Fechar com Escape.
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [open]);

  // Fechar ao tocar fora do menu.
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [open]);

  return (
    <div className="filter-menu" ref={rootRef}>
      <button
        type="button"
        className="filter-menu-btn"
        aria-haspopup="true"
        aria-expanded={open}
        aria-label={label}
        onClick={() => setOpen((v) => !v)}
      >
        <span className="filter-menu-icon" aria-hidden="true">
          ☰
        </span>
        <span className="filter-menu-label">{activeLabel}</span>
      </button>
      {open && (
        <div className="filter-menu-panel" onClick={() => setOpen(false)}>
          {children}
        </div>
      )}
    </div>
  );
}
