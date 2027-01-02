import { useEffect, useRef, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useI18n } from '../i18n';
import { Icon } from './Icon';

function DialogHeaderView({ title, onClose, closeLabel }: {
  title: string;
  onClose: () => void;
  closeLabel: string;
}) {
  return <header className="dialog-header">
    <h2 className="dialog-title">{title}</h2>
    <button type="button" className="dialog-close" aria-label={closeLabel} title={closeLabel} onClick={onClose}>
      <Icon name="close" size={16} />
    </button>
  </header>;
}

function LocalizedDialogHeader({ title, onClose }: { title: string; onClose: () => void }) {
  const { t } = useI18n();
  return <DialogHeaderView title={title} onClose={onClose} closeLabel={t('ble.close')} />;
}

/** Shared modal: move focus in, keep keyboard navigation inside, return it on close. */
export function Dialog({ title, onClose, children, className = '', onKeyDown, showHeader = false, closeLabel }: {
  title: string;
  onClose: () => void;
  children: ReactNode;
  className?: string;
  /** Dialog-level keys: runs first, before this component's Escape/Tab handling. */
  onKeyDown?: (event: ReactKeyboardEvent<HTMLDivElement>) => void;
  /** Render a standard modal header (title + explicit × close button). */
  showHeader?: boolean;
  /** Accessible label for the header close button (defaults to localized "Close"). */
  closeLabel?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const el = ref.current;
    el?.focus();
    return () => previous?.focus();
  }, []);
  const modalClass = className ? `prefs-modal ${className}` : 'prefs-modal';
  return <div className="prefs-overlay" onClick={onClose}>
    <div ref={ref} role="dialog" aria-modal="true" aria-label={title} tabIndex={-1} className={modalClass} onClick={(e) => e.stopPropagation()} onKeyDown={(e) => {
      onKeyDown?.(e);
      if (e.key === 'Escape') { e.stopPropagation(); onClose(); }
      if (e.key !== 'Tab') return;
      const elements = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? [])].filter((el) => {
        if (el.hidden || el.getAttribute('aria-hidden') === 'true') return false;
        // A hidden input is never focusable, yet it matches the input
        // selector above — the custom-field panel's trailing data-field-id
        // marker used to become the "last" tab stop and broke the cycle.
        if (el instanceof HTMLInputElement && el.type === 'hidden') return false;
        if (el.closest('[inert]')) return false;
        // Walk the ancestors for real invisibility (display:none subtrees
        // hold no focusable stop). Geometry checks (offsetWidth) would read
        // zero everywhere in a layoutless test DOM.
        for (let node: HTMLElement | null = el; node && node !== ref.current; node = node.parentElement) {
          if (node instanceof HTMLElement && node.hidden) return false;
          if (getComputedStyle(node).display === 'none') return false;
        }
        return true;
      });
      const first = elements[0], last = elements.at(-1);
      if (!first) { e.preventDefault(); return; }
      if (e.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { e.preventDefault(); last?.focus(); }
      else if (!e.shiftKey && (document.activeElement === last || document.activeElement === ref.current)) { e.preventDefault(); first.focus(); }
    }}>
      {showHeader && (closeLabel !== undefined
        ? <DialogHeaderView title={title} onClose={onClose} closeLabel={closeLabel} />
        : <LocalizedDialogHeader title={title} onClose={onClose} />)}
      {children}
    </div>
  </div>;
}
