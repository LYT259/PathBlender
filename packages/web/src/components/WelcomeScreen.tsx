import { useEffect, useRef, useState } from 'react';
import { isRtl, useI18n } from '../i18n';
import { useTheme } from '../theme';
import dayIcon from '../assets/app-icon-day.png';
import nightIcon from '../assets/app-icon-night.png';
import './WelcomeScreen.css';
import { StarLink } from './ProjectSupport';
import { SHOW_PROJECT_SUPPORT } from '../project-support';
import { engagementText } from '../engagement-copy';
import { Icon } from './Icon';

interface WelcomeScreenProps {
  onImport: () => void;
  onImportFolder?: () => void;
  onOpenSession: () => void;
  onTryExample: () => void;
  exampleLoading?: boolean;
  /** Opens the in-app quick guide; the Help menu carries the same entry. */
  onOpenGuide?: () => void;
  onFirstCheck?: () => void;
}

function hasFilePayload(event: DragEvent): boolean {
  const types = event.dataTransfer?.types;
  return !!types && Array.from(types).includes('Files');
}

export function WelcomeScreen({
  onImport,
  onImportFolder,
  onOpenSession,
  onTryExample,
  exampleLoading = false,
  onOpenGuide,
  onFirstCheck,
}: WelcomeScreenProps) {
  const { t, lang } = useI18n();
  const { resolved } = useTheme();
  const chevron = isRtl(lang) ? 'chevron-left' : 'chevron-right';
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);

  useEffect(() => {
    const onDragEnter = (event: DragEvent) => {
      if (!hasFilePayload(event)) return;
      dragDepth.current += 1;
      setDragging(true);
    };
    const onDragLeave = (event: DragEvent) => {
      if (dragDepth.current === 0) return;
      if (event.relatedTarget === null) dragDepth.current = 0;
      else dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (dragDepth.current === 0) setDragging(false);
    };
    const clearDrag = () => {
      dragDepth.current = 0;
      setDragging(false);
    };
    window.addEventListener('dragenter', onDragEnter);
    window.addEventListener('dragleave', onDragLeave);
    window.addEventListener('drop', clearDrag);
    window.addEventListener('dragend', clearDrag);
    window.addEventListener('blur', clearDrag);
    return () => {
      window.removeEventListener('dragenter', onDragEnter);
      window.removeEventListener('dragleave', onDragLeave);
      window.removeEventListener('drop', clearDrag);
      window.removeEventListener('dragend', clearDrag);
      window.removeEventListener('blur', clearDrag);
    };
  }, []);

  const exampleLabel = t(exampleLoading ? 'welcome.loadingExample' : 'welcome.tryExample');

  return (
    <section
      className={`workspace-empty start-screen${dragging ? ' is-dragging' : ''}`}
      aria-label={t('welcome.title')}
    >
      {dragging && <div className="start-drop-halo" aria-hidden="true" />}
      <div className="start-content">
        <header className="start-brand">
          <img
            className="start-brand-icon"
            src={resolved === 'dark' ? nightIcon : dayIcon}
            alt=""
            width="80"
            height="80"
            draggable={false}
          />
          <h1>PathBlender</h1>
        </header>

        <div className="start-imports">
          <button
            type="button"
            className="start-action start-action-primary start-action-lead welcome-import"
            onClick={onImport}
            aria-label={t('welcome.importFile')}
            aria-description={t('welcome.importFileHint')}
          >
            <span className="start-card-top" aria-hidden="true">
              <span className="start-icon-badge start-icon-badge-solid">
                <Icon name="path-file" size={20} strokeWidth={1.8} />
              </span>
              <span className="start-chevron">
                <Icon name={chevron} size={15} strokeWidth={1.85} />
              </span>
            </span>
            <span className="start-card-copy">
              <span className="start-action-title">{t('welcome.importFile')}</span>
              <span className="start-action-hint" aria-hidden="true">{t('welcome.importFileHint')}</span>
            </span>
          </button>

          {onImportFolder && (
            <button
              type="button"
              className="start-action start-action-primary welcome-folder-import"
              onClick={onImportFolder}
              aria-label={t('library.importFolder')}
              aria-description={t('welcome.importFolderHint')}
            >
              <span className="start-card-top" aria-hidden="true">
                <span className="start-icon-badge start-icon-badge-soft">
                  <Icon name="folder" size={20} strokeWidth={1.8} />
                </span>
                <span className="start-chevron">
                  <Icon name={chevron} size={15} strokeWidth={1.85} />
                </span>
              </span>
              <span className="start-card-copy">
                <span className="start-action-title">{t('library.importFolder')}</span>
                <span className="start-action-hint" aria-hidden="true">{t('welcome.importFolderHint')}</span>
              </span>
            </button>
          )}
        </div>

        <div className="start-secondary">
          <button
            type="button"
            className="start-action start-row welcome-open-session"
            onClick={onOpenSession}
            aria-label={t('welcome.openSession')}
            aria-description={t('welcome.openSessionHint')}
          >
            <span className="start-row-icon" aria-hidden="true">
              <Icon name="session-file" size={18} strokeWidth={1.75} />
            </span>
            <span className="start-row-copy">
              <span className="start-action-title">{t('welcome.openSession')}</span>
              <span className="start-action-hint" aria-hidden="true">{t('welcome.openSessionHint')}</span>
            </span>
            <span className="start-chevron" aria-hidden="true">
              <Icon name={chevron} size={14} strokeWidth={1.85} />
            </span>
          </button>

          <button
            type="button"
            className="start-action start-row welcome-try-example"
            onClick={onTryExample}
            disabled={exampleLoading}
            aria-busy={exampleLoading}
            aria-label={exampleLabel}
            aria-description={t('welcome.exampleHint')}
          >
            <span className="start-row-icon" aria-hidden="true">
              <Icon name="play-circle" size={18} strokeWidth={1.75} />
            </span>
            <span className="start-row-copy">
              <span className="start-action-title">{exampleLabel}</span>
              <span className="start-action-hint" aria-hidden="true">{t('welcome.exampleHint')}</span>
            </span>
            <span className="start-chevron" aria-hidden="true">
              <Icon name={chevron} size={14} strokeWidth={1.85} />
            </span>
          </button>

          {onFirstCheck && (
            <button
              type="button"
              className="start-action start-row welcome-first-check"
              onClick={onFirstCheck}
              aria-label={engagementText(lang, 'firstCheck')}
              aria-description={engagementText(lang, 'firstCheckHint')}
            >
              <span className="start-row-icon" aria-hidden="true">
                <Icon name="route-check" size={18} strokeWidth={1.75} />
              </span>
              <span className="start-row-copy">
                <span className="start-action-title">{engagementText(lang, 'firstCheck')}</span>
                <span className="start-action-hint" aria-hidden="true">{engagementText(lang, 'firstCheckHint')}</span>
              </span>
              <span className="start-chevron" aria-hidden="true">
                <Icon name={chevron} size={14} strokeWidth={1.85} />
              </span>
            </button>
          )}
        </div>

        {(onOpenGuide || SHOW_PROJECT_SUPPORT) && (
          <div className="start-guide">
            {onOpenGuide && (
              <button type="button" className="start-guide-link" onClick={onOpenGuide}>
                <Icon name="help" size={14} strokeWidth={1.75} />
                {t('menu.userGuide')}
              </button>
            )}
            {onOpenGuide && SHOW_PROJECT_SUPPORT && <span className="start-guide-dot" aria-hidden="true" />}
            <StarLink />
          </div>
        )}
      </div>
    </section>
  );
}
