import { useId } from 'react';
import { useI18n } from '../i18n';
import { ACCENT_CHOICES, type AccentColor } from '../theme';
import { Icon } from './Icon';

/** Swatch fills are the fixed base chips (the user-specified values), not the
 *  theme-derived tokens — a preview must show the accent's identity, not its
 *  per-mode adjustment, and must stay visible in both modes on its own. */
export const ACCENT_SWATCH: Record<AccentColor, string> = {
  blue: '#007aff',
  red: '#911d23',
  steel: '#355c7d',
  bronze: '#b08d57',
  silver: '#b5b8bb',
};

/** High-contrast checkmark ink paired with each fixed swatch chip fill. */
const ACCENT_SWATCH_FG: Record<AccentColor, string> = {
  blue: '#ffffff',
  red: '#ffffff',
  steel: '#ffffff',
  bronze: '#1c1c1e',
  silver: '#1c1c1e',
};

/**
 * Controlled picker for the interface accent color (theme.tsx, 2026-10-17).
 * Five named swatch radios in the user-fixed order (ACCENT_CHOICES): azure
 * (the default), crimson, steel blue, bronze, silver gray. Selection shows
 * through an explicit active border, tinted chip surface, heavier label, and
 * a checkmark icon inside the swatch (never color alone), and works with
 * keyboard and screen readers via the native radio group. The parent stages
 * drafts; Save applies and persists, Cancel discards. Independent from the
 * theme mode and the app-icon preferences on purpose. Display names are
 * product vocabulary — the stored ids never change with them.
 */
export function AccentPicker({ value, onChange }: {
  value: AccentColor;
  onChange: (value: AccentColor) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  return <div className="preferences-group preferences-appearance-group preferences-accent-group">
    <fieldset className="preferences-appearance preferences-accent-appearance">
      <legend>{t('prefs.accent')}</legend>
      <div className="preferences-accent-options">
        {ACCENT_CHOICES.map((choice) => {
          const label = t(`accent.${choice}`);
          const checked = value === choice;
          return <label key={choice} className="preferences-accent-choice" title={label}>
            <input type="radio" name={`${id}-accent`} value={choice} checked={checked} onChange={() => onChange(choice)} />
            <span className="preferences-accent-chip">
              <span
                className="preferences-accent-swatch"
                aria-hidden="true"
                style={{ background: ACCENT_SWATCH[choice], color: ACCENT_SWATCH_FG[choice] }}
              >
                {checked && <Icon name="check" size={10} />}
              </span>
              <span className="preferences-accent-label">{label}</span>
            </span>
          </label>;
        })}
      </div>
    </fieldset>
  </div>;
}
