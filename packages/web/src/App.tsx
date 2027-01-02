import { SelectControl } from './components/SelectControl';
import { moveTeamOrder } from './team-order';
import { previewRouteFor, useRoutePreviewClock } from './route-preview';
import { dimmedPathRobotIds, previewDimsPath } from './start-zone-view';
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSessionHistory } from './session-history';
import { robotsForAlliance, robotsForSession, restoreSessionAlliance } from './session-alliance';
import { isExampleRobot, refreshExampleRobots } from './example-robot';
import { EXAMPLE_RELOADING, consumeExampleRetryFlag, loadWelcomeExample, prefetchWelcomeExample } from './example-loader';
import { remapColorblind } from '@pathblender/core';
import { Icon } from './components/Icon';
import { Dialog } from './components/Dialog';
import type { TeamOrderUI } from './components/TeamOrderUI';
import { GuideDialog } from './components/GuideDialog';
import { TeamAllianceDialog } from './components/TeamAllianceDialog';
import { PreferencesPanel } from './components/PreferencesPanel';
import { WelcomeScreen } from './components/WelcomeScreen';
import { UsageTip, useUsageTip } from './components/UsageTip';
import { OnboardingTasks, useTourProgress, type TourTaskId } from './components/OnboardingTasks';
import {
  applyAllianceChange,
  applyProfileToRobot,
  comparePlanVsLog,
  CUSTOM_FIELD_ID,
  detectCollisions,
  detectFieldBounds,
  detectFormat,
  detectObstacleCollisions,
  obstaclesForField,
  deserializeSession,
  FIELDS,
  fieldById,
  isHootFileName,
  isWpilogFileName,
  parsePathFile,
  parseRobotProfile,
  ParseError,
  REBUILT_2026,
  serializeSession,
  sessionDuration,
  setTeamAlliance,
  hasEmptyArrangement,
  withFieldVariant,
  type Alliance,
  type FieldArtStyle,
  withSeasonGeometry,
} from '@pathblender/core';
import type { CollisionInterval, DetectedFormat, FieldPackage, ObstacleCollisionInterval, OutOfBoundsInterval, RobotGeometry, RobotProfile, SessionCheckConditions, SessionCheckState, SessionTrajectory, Trajectory } from '@pathblender/core';
import { filesFromDataTransfer, toIncoming, type IncomingFile } from './dropped-files';
import {
  createImportOriginalsStore,
  type ImportBatchId,
  type ImportOriginalsStore,
} from './import-originals';
import { WpilogImportDialog, type WpilogImportResult, type WpilogIncomingFile } from './wpilog/WpilogImportDialog';
import { HootImportFlow } from './hoot/HootImportFlow';
import { routeHootFiles } from './hoot/gate';
import { ShareDialog } from './ble/ShareDialog';
import { bleCancel } from './ble/client';
import './wpilog/WpilogImportDialog.css';
import './hoot/HootImportFlow.css';
import { displayName, robotsFromImport, routeLabel, sameRouteTrajectory, type LibraryProfile, type LibraryRoute } from './route-library';
import { robotIdentity } from './robot-identity';
import { useLengthUnit } from './length-units';
import { PlanVsLogPanel } from './components/PlanVsLogPanel';
import { compareText, createCompareTranslator } from './compare-copy';
import { withTeamPlaceholders } from './team-placeholder';
import { withColorblindPalette } from './session-colors';
import { loadAutosave, readSessionUi, saveAutosave } from './autosave';
import { saveText, saveBytes } from './download';
import { buildSolutionPackage } from './solution-package';
import { buildMenuSpec, buildToolbarMenuItems, menuCommandIds, menuSpecPayload } from './menu-spec';
import { ToolbarMenu } from './components/MenuBar';
import { APP_VERSION } from './version-info';
import { fieldImageFor } from './field-images';
import { FIELD3D_MODELS } from './field3d-models';
import { FieldCanvas, type FieldCanvasHandle } from './components/FieldCanvas';
import type { RobotLabelMemory } from './robot-label-layout';
import type { FieldCanvas3DHandle } from './components/FieldCanvas3D';
const FieldCanvas3D = lazy(() => import('./components/FieldCanvas3D').then((module) => ({ default: module.FieldCanvas3D })));
import { Timeline } from './components/Timeline';
import { SequenceTimelineComposer } from './components/SequenceTimelineComposer';
import { RobotList, RobotInspector } from './components/RobotList';
import { applySequenceSegments, sequenceViewFor, type AutoSequenceSegment } from './auto-sequence-state';
import { clipsFor, sameClipLayout, segmentsFromClips, type TimelineClip } from './sequence-timeline-clips';
import { applyUploadedProfile } from './robot-profile-ui';
import { checkSequenceJoins } from '@pathblender/core';
import { ConflictPanel } from './components/ConflictPanel';
import { ImportBanner } from './components/ImportBanner';
import { usePlayback } from './playback';
import { playbackEnd, usePlaybackRange } from './playback-range';
import { I18nProvider, isRtl, useI18n } from './i18n';
import { seasonLabel } from './i18n/season-names';
import { CustomFieldPanel } from './components/CustomFieldPanel';
import { useUpdateChannel, type UpdateChannel } from './update-channel';
import { formatPackageLabel, getUpdateSupport, runUpdateCheck, type UpdateSupport } from './update-check';
import { createSessionGuard, type SessionGuard } from './update-guard';
import { listenPrefs, readColorblind } from './pref-sync';
import { effectiveReverseScroll, useMouseControls, useReverseScrollZoom } from './mouse-controls';
import { setReverseScrollZoom } from './zoom';
import { VIEWER_ONLY } from './viewer';
import { StarLink, ProjectSupport } from './components/ProjectSupport';
import { SHOW_PROJECT_SUPPORT, GITHUB_URL } from './project-support';
import { FirstCheckGuide } from './components/FirstCheckGuide';
import { createFirstCheck, delayPracticeB, isFirstCheckSession, PRACTICE_B_ID, PRACTICE_FIELD } from './first-check';
import { disableWindowBackgroundDrag, startWindowDrag, updateWindowBackgroundDrag } from './window-chrome';

const SESSION_EXT = '.pb';
// Sessions saved before the 2026-10-03 rename carry the legacy double
// extension; they must keep opening (naming-is-contract: files on disk).
const LEGACY_SESSION_EXT = '.ghpb.json';
const isSessionFileName = (name: string) => name.endsWith(SESSION_EXT) || name.endsWith(LEGACY_SESSION_EXT);
// The field + variant survive refreshes (a custom field is not persisted —
// its definition lives only in the session payload).
const FIELD_PREF_KEY = 'pb.field';
type FieldPref = { id: string; variant: 'welded' | 'andymark'; style: FieldArtStyle };
function loadFieldPref(): FieldPref {
  // First-run defaults (user directive 2026-10-02): the current season,
  // welded construction, schematic artwork, 2D view.
  const fallback: FieldPref = { id: REBUILT_2026.id, variant: 'welded', style: 'schematic' };
  try {
    const raw = localStorage.getItem(FIELD_PREF_KEY);
    if (!raw) return fallback;
    const p = JSON.parse(raw) as Partial<FieldPref>;
    const f = p.id ? fieldById(p.id) : undefined;
    if (!f) return fallback;
    return {
      id: f.id,
      variant: p.variant === 'andymark' && f.aprilTagsAndyMark ? 'andymark' : 'welded',
      style: p.style === 'rendered' ? 'rendered' : 'schematic',
    };
  } catch {
    return fallback;
  }
}
function rememberFieldPrefs(id: string, variant: 'welded' | 'andymark', style: FieldArtStyle) {
  if (id === CUSTOM_FIELD_ID) return;
  try {
    localStorage.setItem(FIELD_PREF_KEY, JSON.stringify({ id, variant, style }));
  } catch {
    /* private browsing — stickiness is best-effort */
  }
}

// The 2D/3D choice survives app restarts too (user directive 2026-10-02):
// leaving in 3D means the next launch opens in 3D. Only the user's own
// toggles are written — the model-less-season auto-fallback must not erase
// the stored preference.
const VIEW3D_KEY = 'pb.view3d';
function loadView3D(): boolean {
  try {
    return localStorage.getItem(VIEW3D_KEY) === '1';
  } catch {
    return false;
  }
}
function rememberView3D(on: boolean) {
  try {
    localStorage.setItem(VIEW3D_KEY, on ? '1' : '0');
  } catch {
    /* best-effort */
  }
}

// Native menus supplement the same visible workspace actions.
const IS_DESKTOP = '__TAURI_INTERNALS__' in window || location.protocol === 'tauri:' || location.protocol === 'asset:';

function bindBatchToSlots(
  store: ImportOriginalsStore,
  batchId: ImportBatchId,
  additions: readonly SessionTrajectory[],
): void {
  store.bindBatchToImportResults(batchId, additions);
  for (const robot of additions) {
    store.bindRouteIdsToRobot(robot.trajectory.id, (robot.routeOptions ?? []).map((o) => o.id));
    store.bindProfileIdsToRobot(robot.trajectory.id, (robot.profileOptions ?? []).map((p) => p.id));
  }
  store.discardUnassigned(batchId);
}

export function App() {
  return (
    <I18nProvider>
      <AppBody />
    </I18nProvider>
  );
}

function AppBody() {
  const { lang, t: tr, n } = useI18n();
  const [lengthUnit] = useLengthUnit();
  // Reverse-scroll lives in the zoom module both canvases read — keep it
  // in sync here so 2D also flips while no 3D scene is mounted. The saved
  // checkbox reverses each scheme's own factory direction (Onshape scroll
  // up = zoom in, SOLIDWORKS scroll up = zoom out), so what the zoom
  // module receives is the EFFECTIVE flag.
  const [reverseScroll] = useReverseScrollZoom();
  const [mouseControlsScheme] = useMouseControls();
  useEffect(() => {
    setReverseScrollZoom(effectiveReverseScroll(mouseControlsScheme, reverseScroll));
  }, [mouseControlsScheme, reverseScroll]);
  const { channel: updateChannel } = useUpdateChannel();
  const [initialFieldPref] = useState(loadFieldPref);
  const { robots: sourceRobots, alliance, setRobots, setScene, setComposerOpen, change, composerOpen, fieldId, fieldVariant, fieldStyle, customField, customImageUrl, undo, redo, canUndo, canRedo } = useSessionHistory(initialFieldPref);
  const [previewRouteId, setPreviewRouteId] = useState<string | null>(null);
  // Which robot's library a hovered route resolves through (user 2026-10-08):
  // while editing one team, hovering another team's placed leg previews that
  // team's route. Undefined = the robot being edited (library hover/keys).
  const [previewRobotId, setPreviewRobotId] = useState<string | undefined>(undefined);
  // Live drag what-if (user 2026-10-11): the composer's in-lane drag
  // candidate as (robotId, candidate arrangement). Render-only rehearsal —
  // injected downstream of the committed store, so history, autosave and
  // exports never see it; release commits through the normal onChange path.
  const [dragPreview, setDragPreview] = useState<{ robotId: string; clips: TimelineClip[] } | null>(null);
  // The composer already dedupes emissions; this guard keeps an identical
  // re-report from re-rendering the field anyway.
  const onComposerDragPreview = useCallback((robotId: string, clips: TimelineClip[] | null) => {
    setDragPreview((prev) => {
      if (clips === null) return prev === null ? prev : null;
      if (prev && prev.robotId === robotId && sameClipLayout(prev.clips, clips)) return prev;
      return { robotId, clips };
    });
  }, []);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  // Bumped by Edit ▸ Rename Selected Team — RobotList opens the inline editor.
  const [renameSignal, setRenameSignal] = useState(0);
  const [inspectorMode, setInspectorMode] = useState<'checks' | 'robot'>('checks');
  // Temporary Plan vs. Log comparison view (Stage 07-2A): never mutates
  // `robots`, `visible`, collision checks, selection, or session persistence.
  const [compareOpen, setCompareOpen] = useState(false);
  const [comparePlanKey, setComparePlanKey] = useState<string | null>(null);
  const [compareLogKey, setCompareLogKey] = useState<string | null>(null);
  const [compareOffsetS, setCompareOffsetS] = useState(0);
  const [compareAutoAlign, setCompareAutoAlign] = useState(false);
  const [compareLogs, setCompareLogs] = useState<Array<{ id: string; relPath: string; trajectory: Trajectory }>>([]);
  const [compareWpilogQueue, setCompareWpilogQueue] = useState<WpilogIncomingFile[] | null>(null);
  const compareLogInputRef = useRef<HTMLInputElement>(null);
  const resetCompareState = useCallback(() => {
    setCompareOpen(false);
    setComparePlanKey(null);
    setCompareLogKey(null);
    setCompareOffsetS(0);
    setCompareAutoAlign(false);
    setCompareLogs([]);
    setCompareWpilogQueue(null);
  }, []);
  const [errors, setErrors] = useState<{ fileName: string; message: string }[]>([]);
  const [view3D, setView3D] = useState(loadView3D);
  // Once the user has entered 3D this session, the 3D canvas stays mounted
  // (hidden while 2D shows): remounting it rebuilds the whole WebGL scene
  // and re-uploads the field model, which showed "loading 3D view…" on every
  // 2D→3D switch. With it parked, the switch is instant (user request
  // 2026-10-06). First entry still lazy-loads the chunk behind Suspense.
  const [ever3D, setEver3D] = useState(loadView3D);
  const [showPrefs, setShowPrefs] = useState(false);
  const [showHelp, setShowHelp] = useState(false);
  // In-app quick guide (onboarding plan §5): Help menu, welcome screen link.
  const [showGuide, setShowGuide] = useState(false);
  // Composer focus round trip (2026-10-06 keyboard pass): entering stores
  // the element that opened it, leaving puts focus back there — or on the
  // timeline's arrange button when the trigger is gone — so Escape never
  // strands the keyboard on <body>.
  const composerTriggerRef = useRef<HTMLElement | null>(null);
  const composeButtonRef = useRef<HTMLButtonElement | null>(null);
  function openPreferences() {
    if (!IS_DESKTOP) { setShowPrefs(true); return; }
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('open_preferences'))
      .catch(() => setShowPrefs(true));
  }
  /** Menu "Check for Updates" (user request 2026-10-16): land the settings
   * window on its Updates section with the check already running — visible
   * "checking…" feedback at once (the old one-shot menu check showed nothing
   * until the network answered), and a found update becomes the explicit
   * two-step install flow instead of a silent download+relaunch. */
  function openPreferencesOnUpdates() {
    if (!IS_DESKTOP) { setShowPrefs(true); return; }
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('open_preferences', { updates: true }))
      .catch(() => setShowPrefs(true));
  }
  /** External links: the desktop shell owns the default browser, the web opens a tab. */
  function openExternalUrl(url: string) {
    if (!IS_DESKTOP) { window.open(url, '_blank', 'noopener'); return; }
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('open_external', { url }))
      .catch(() => { window.open(url, '_blank', 'noopener'); });
  }
  const [exampleLoading, setExampleLoading] = useState(false);
  // A file import wins over a pending example module load.
  const exampleRequest = useRef(0);
  const { visible: showPlayTip, dismiss: dismissPlayTip } = useUsageTip('play');
  const { visible: showCheckTip, dismiss: dismissCheckTip } = useUsageTip('checks');
  // Post-import basics check (plan §4.4): surfaces once after a real import
  // (not with the example — its settings are curated) and dismisses locally.
  const [cfOpen, setCfOpen] = useState(false);
  const [toast, setToast] = useState<{ msg: string; kind: 'ok' | 'error' } | null>(null);
  const toastTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
  }, []);
  const flash = useCallback((msg: string, kind: 'ok' | 'error' = 'ok', ms = 2500) => {
    if (toastTimer.current !== null) window.clearTimeout(toastTimer.current);
    setToast({ msg, kind });
    toastTimer.current = window.setTimeout(() => {
      toastTimer.current = null;
      setToast(null);
    }, ms);
  }, []);
  const importInputRef = useRef<HTMLInputElement>(null);
  const sessionInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<FieldCanvasHandle>(null);
  const canvas3DRef = useRef<FieldCanvas3DHandle>(null);
  // 2D card memory lives here because the 2D canvas unmounts while 3D is
  // shown; the 3D overlay keeps its own (it stays mounted, merely inactive).
  const labelMemory2D = useRef(new Map<string, RobotLabelMemory>());
  const baseField = fieldId === CUSTOM_FIELD_ID && customField ? customField : fieldById(fieldId);
  // The 2D artwork, its calibration, the tag overlay and the 3D beacons all
  // follow the selected field construction.
  const field = useMemo(
    () => (baseField ? withFieldVariant(baseField, fieldVariant, fieldStyle) : baseField),
    [baseField, fieldVariant, fieldStyle],
  );
  // Keep source paths in their original blue-side un-mirrored frame:
  // - `robots` is the derived display/analysis view (alliance flip + per-team
  //   mirror) consumed by renderers, collision checks, inspectors and package
  //   previews/summaries.
  // - `sessionRobots` is the persistence frame (alliance flip only; mirror
  //   stays a slot flag without baking the reflection into samples) consumed
  //   by File ▸ Save, autosave, and solution-package .pb entries so restore
  //   applies mirroring exactly once (#455).
  const robots = useMemo(() => robotsForAlliance(sourceRobots, alliance, field), [sourceRobots, alliance, field]);
  const sessionRobots = useMemo(() => robotsForSession(sourceRobots, alliance, field), [sourceRobots, alliance, field]);
  // Live drag what-if injection (user 2026-10-11): the candidate replaces
  // the dragged robot's arrangement DOWNSTREAM of the committed store on
  // purpose — autosave, session save, exports, the timeline and the robot
  // list all keep reading `robots`, while rendering and checks
  // (seasonRobots → visible → conflicts/bounds/dimPathIds/canvases) follow
  // `liveRobots`. Nothing persists mid-drag.
  const liveRobots = useMemo(() => {
    if (!dragPreview) return robots;
    return robots.map((robot) => robot.trajectory.id === dragPreview.robotId
      ? applySequenceSegments(robot, segmentsFromClips(dragPreview.clips))
      : robot);
  }, [robots, dragPreview]);
  const hasRobots = robots.length > 0;
  // Keyboard landing (2026-10-06 keyboard pass): the welcome button that
  // loaded the example is unmounted by the very action it triggered, which
  // dropped focus onto <body> — and the library sits ~48 tab stops deep, so
  // the keyboard needs to be handed a home. It lands silently: a focus ring
  // painted on a freshly opened app reads as a stray box over the first team
  // (user directive, 2026-10-06), and the first real key or click restores
  // ordinary focus styling.
  useEffect(() => {
    if (!hasRobots) return;
    if (document.activeElement !== document.body) return;
    const target = document.querySelector<HTMLElement>('.robot-library-select');
    if (!target) return;
    target.classList.add('focus-silent');
    target.focus();
    const clear = () => {
      target.classList.remove('focus-silent');
      document.removeEventListener('keydown', clear);
      document.removeEventListener('pointerdown', clear);
    };
    document.addEventListener('keydown', clear);
    document.addEventListener('pointerdown', clear);
    return clear;
  }, [hasRobots]);
  const fieldImageUrl = fieldImageFor(fieldId, fieldVariant, fieldStyle, customImageUrl);
  // Per-season rule-max geometry (MK5i plan, 2026-10-02): default-geometry
  // robots are re-resolved against the selected field's season, so checks
  // and rendering follow the season switch; file-provided sizes always win.
  const seasonRobots = useMemo(
    () => liveRobots.map((r) => withSeasonGeometry(r, field.year)),
    [liveRobots, field],
  );
  // 3D exists only where an official model does (2022+). Model-less seasons
  // (2018–2020) and custom fields offer no 3D at all — the hand-built
  // stand-in 3D was removed by user directive (2026-10-01).
  const field3dAvailable = !!FIELD3D_MODELS[fieldId];
  useEffect(() => {
    if (view3D && !field3dAvailable) setView3D(false);
  }, [view3D, field3dAvailable]);
  // One 2D/3D toggle and one view reset shared by the buttons and the
  // keyboard shortcuts (same business handler, never a second path).
  // Switching to 3D also arms the parked-canvas flag (#219).
  const setViewPref = useCallback((on: boolean) => {
    if (on) setEver3D(true);
    setView3D(on);
    rememberView3D(on);
  }, []);
  const resetView = useCallback(() => {
    if (view3D) canvas3DRef.current?.resetCam();
    else canvasRef.current?.fit();
  }, [view3D]);
  // Prewarm (2026-10-06 follow-up report): parking alone only made repeat
  // switches instant — the FIRST 3D click of a session still paid the whole
  // build synchronously (two WebGL contexts, the field GLB parse, shader
  // compile, the 4096² shadow bake), which read as "the click takes quite a
  // while to react". So once robots exist and the season has an official
  // model, mount the parked canvas hidden before any 3D click. Idle-deferred
  // with a timeout so it cannot starve behind continuous playback, and the
  // canvas renders one warm frame while hidden (FieldCanvas3D.warmup), so
  // shaders and GPU buffers are ready before the user ever switches.
  const [prewarm3D, setPrewarm3D] = useState(false);
  useEffect(() => {
    if (ever3D || !field3dAvailable || robots.length === 0) return;
    const idle = typeof requestIdleCallback === 'function'
      ? (cb: () => void) => requestIdleCallback(cb, { timeout: 3000 })
      : (cb: () => void) => window.setTimeout(cb, 600);
    const cancel = typeof cancelIdleCallback === 'function'
      ? (id: number) => cancelIdleCallback(id)
      : (id: number) => window.clearTimeout(id);
    const id = idle(() => setPrewarm3D(true));
    return () => cancel(id);
  }, [ever3D, field3dAvailable, robots.length]);
  // Field/variant memory is written ONLY from the user's own selects —
  // session-file restores must not overwrite it.

  // An explicitly EMPTY arrangement keeps its sidebar row but leaves the
  // stage: no honest pose to draw (the robot is not "parked", it is not
  // running an auto) and a phantom 0 s collision otherwise (user report
  // 2026-10-08, with screenshot).
  const visible = useMemo(() => seasonRobots.filter((r) => r.visible && !hasEmptyArrangement(r)), [seasonRobots]);
  const duration = sessionDuration(robots);
  // Bug report 2026-10-05: with playback range 'Current paths', hiding the
  // longest robot must shorten the loop to the longest VISIBLE one —
  // including mid-playback hides and every-robot-hidden (playback simply
  // stops, like an empty session). 'Full timeline' and collision checks keep
  // using their own scopes.
  const visibleDuration = sessionDuration(visible);
  const [playbackRange, setPlaybackRange] = usePlaybackRange();
  const previewSource = useMemo(() => composerOpen && previewRouteId
    ? previewRouteFor(previewRobotId
        ? sourceRobots.find((robot) => robot.trajectory.id === previewRobotId)
        : sourceRobots.find((robot) => robot.trajectory.id === selectedId) ?? sourceRobots[0], previewRouteId)
    : undefined, [composerOpen, previewRouteId, previewRobotId, sourceRobots, selectedId]);
  const previewTime = useRoutePreviewClock(previewSource);
  const previewRobots = useMemo(() => previewSource
    ? robotsForAlliance([previewSource], alliance, field).map((robot) => withSeasonGeometry(robot, field.year))
    : undefined, [previewSource, alliance, field]);
  // Field-gray for illegal starts (user 2026-10-09): a path whose first
  // driven leg starts outside the season's legal starting region renders
  // gray instead of the team color — the field-side twin of the composer's
  // first-leg gate, applied to paths that are already on the field
  // (imported files, restored sessions). A route preview grays only while
  // the picker would gate it too (target arrangement empty), so the field
  // never disagrees with the row being hovered. `visible` is the alliance
  // VIEW (red-frame under red), so the field goes along and the predicate
  // flips red samples back to blue — one verdict for both views.
  const dimPathIds = useMemo(() => {
    if (previewSource) {
      const target = previewRobotId
        ? sourceRobots.find((robot) => robot.trajectory.id === previewRobotId)
        : sourceRobots.find((robot) => robot.trajectory.id === selectedId) ?? sourceRobots[0];
      return previewDimsPath(target, previewSource, field.startZone, field)
        ? new Set([previewSource.trajectory.id])
        : new Set<string>();
    }
    return dimmedPathRobotIds(visible, field.startZone, field);
  }, [previewSource, previewRobotId, sourceRobots, selectedId, visible, field]);
  useEffect(() => { setPreviewRouteId(null); setPreviewRobotId(undefined); setDragPreview(null); }, [composerOpen, selectedId]);
  // One transport end for BOTH modes (user 2026-10-07): editing used to
  // force the full auto period; the playback-range choice now governs
  // inside the composer too, with a synced selector in its control bar.
  const playbackEndS = playbackEnd(playbackRange === 'paths' ? visibleDuration : duration, field.autoPeriodS, playbackRange);
  // While editing, the playhead may park beyond the composed end — anywhere
  // on the auto axis — because it doubles as the route-library insertion
  // point (user 2026-10-08). Replay still loops at the range end.
  const playback = usePlayback(playbackEndS, !!previewSource, composerOpen ? field.autoPeriodS : playbackEndS);
  const { t, setT } = playback;
  useEffect(() => {
    if ((playback.playing || t > 0) && showPlayTip) dismissPlayTip();
  }, [playback.playing, t, showPlayTip, dismissPlayTip]);
  // Undo/redo (restored 2026-10-04) — like every history step, they cancel
  // playback and a pending example so the restored scene is what you see.
  const undoSession = useCallback(() => { exampleRequest.current += 1; setExampleLoading(false); playback.setPlaying(false); undo(); }, [playback.setPlaying, undo]);
  const redoSession = useCallback(() => { exampleRequest.current += 1; setExampleLoading(false); playback.setPlaying(false); redo(); }, [playback.setPlaying, redo]);

  // Colorblind-safe robot palette (§7.3-3): the toggle remaps default
  // palette colors in place; custom colors pass through (core remap).
  const [colorblind, setColorblind] = useState(readColorblind);
  // Robots entering the state (restore, imports, example) read the CURRENT
  // preference through this ref — the effect below only runs when the
  // toggle flips, so it never sees arrivals made while the preference was
  // already on.
  const colorblindRef = useRef(colorblind);
  useEffect(() => {
    colorblindRef.current = colorblind;
    setRobots((prev) =>
      prev.length === 0 ? prev : prev.map((r) => ({ ...r, color: remapColorblind(r.color, colorblind) })),
    );
    // The preference itself persists via the settings panel; the remap
    // effect above only needs to run when the toggle flips.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [colorblind]);
  useEffect(
    () =>
      listenPrefs((key, v) => {
        if (key === 'colorblindPalette') setColorblind(v === '1');
      }),
    [],
  );

  // §6.5-①: the tolerance slider rescans pair windows at relative start
  // shifts ±2δ — worst-case execution timing, not just the paper plan.
  const [toleranceS, setToleranceS] = useState(0);
  // Check-condition fallback state from the most recent .pb / autosave restore (#430).
  const [checkRestoreState, setCheckRestoreState] = useState<SessionCheckState | null>(null);
  const checkConditions = useMemo<SessionCheckConditions>(
    () => ({
      toleranceS,
      fieldVariant: field?.aprilTagsAndyMark ? fieldVariant : 'welded',
    }),
    [toleranceS, fieldVariant, field?.aprilTagsAndyMark],
  );
  // The canvas-bar overlay pair (trail tape + occupancy heatmap) defaults to
  // both ON, and each side toggles independently — both-on, both-off and
  // either mix are all valid (user request 2026-10-07).
  const [showTrail, setShowTrail] = useState(true);
  const [showHeatmap, setShowHeatmap] = useState(true);
  // Hidden robots are absent for checks too (user request 2026-10-04):
  // their conflict rings, bounds notes and panel entries disappear with
  // the robot and come back when it does — detection and display both
  // follow the visible set.
  const conflicts = useMemo(
    () => detectCollisions(visible, { toleranceS: toleranceS > 0 ? toleranceS : undefined }),
    [visible, toleranceS],
  );
  const bounds = useMemo(() => detectFieldBounds(visible, field), [visible, field]);
  // Field-obstacle checks follow the same visible set and re-key on the
  // construction variant (2025 welded vs AndyMark hulls differ ~7 cm).
  const obstacleDefs = useMemo(() => obstaclesForField(field, fieldVariant), [field, fieldVariant]);
  const obstacleHits = useMemo(() => detectObstacleCollisions(visible, obstacleDefs), [visible, obstacleDefs]);

  // .path texts stay available so later .auto imports can resolve their
  // pathName references (within the same batch or across this session).
  const pathTextsRef = useRef(new Map<string, string>());
  // A loose configuration picked before any loose import waits for the next loose import.
  const pendingProfilesRef = useRef<LibraryProfile[]>([]);
  const folderInputRef = useRef<HTMLInputElement>(null);
  // Strict per-robot original-file ownership store (#432/#437). Replaces the
  // old global relPath/settings Maps so same-name files stay isolated per team
  // and .pb-restored teams never borrow another team's in-memory originals.
  const importOriginalsRef = useRef(createImportOriginalsStore());
  const wpilogBatchIdRef = useRef<ImportBatchId | null>(null);
  const hootBatchIdRef = useRef<ImportBatchId | null>(null);
  const hootPendingWpilogRef = useRef(false);
  // Pending .wpilog logs awaiting the user's pose/interval selection. The
  // dialog owns the parse; confirmed routes re-enter the normal pipeline.
  const [wpilogQueue, setWpilogQueue] = useState<WpilogIncomingFile[] | null>(null);
  // Pending .hoot logs queued for the desktop converter flow (HOOT import,
  // 2026-11). Task 7 only fills it; Task 8 mounts the dialog that drains it.
  const [hootQueue, setHootQueue] = useState<Array<{ file: File; relPath: string }> | null>(null);
  // Parsed-but-uncommitted folder import awaiting the per-team alliance
  // choice (red book #14): the dialog lists one row per team folder and the
  // commit applies each choice through the import layer.
  const [teamAllianceQueue, setTeamAllianceQueue] = useState<{
    routes: LibraryRoute[];
    profiles: LibraryProfile[];
    batchId: ImportBatchId;
  } | null>(null);
  // BLE nearby-share dialog (2026-11): open from File ▸ Share nearby; the
  // dialog itself gates on the host (web shows a desktop-only notice).
  const [bleShareOpen, setBleShareOpen] = useState(false);

  const importFiles = useCallback(async (files: FileList | File[] | IncomingFile[], opts?: { fromFolder?: boolean }) => {
    exampleRequest.current += 1;
    setExampleLoading(false);
    const nextErrors: { fileName: string; message: string }[] = [];
    const incoming = toIncoming(files);
    // A folder drop/pick is any import that carries paths below its root.
    const fromFolder = opts?.fromFolder ?? incoming.some((f) => f.relPath.includes('/'));
    const store = importOriginalsRef.current;
    // CTRE .hoot logs stop at the gate — never at the text parsers. Browsers
    // get the explicit desktop/Phoenix-Tuner notice; desktop queues
    // probe-convertible files for the Task 8 converter flow.
    const routedHoot = await routeHootFiles(incoming, IS_DESKTOP);
    for (const error of routedHoot.errors) {
      nextErrors.push({ fileName: sanitizeDisplayPath(error.relPath), message: tr(error.key, 'vars' in error ? error.vars : undefined) });
    }
    if (routedHoot.desktopQueue.length > 0) {
      if (hootBatchIdRef.current) store.addToBatch(hootBatchIdRef.current, routedHoot.desktopQueue);
      else hootBatchIdRef.current = store.createBatch('hoot', routedHoot.desktopQueue);
      setHootQueue((prev) => [...(prev ?? []), ...routedHoot.desktopQueue]);
    }
    // Binary .wpilog logs detour into the selection dialog: the container
    // parses there (worker), the user confirms pose source + auto interval,
    // and the confirmed extraction re-enters the normal route pipeline.
    const wpilogFiles = incoming.filter(({ file }) => isWpilogFileName(file.name));
    const textIncoming = incoming.filter(({ file }) => !isWpilogFileName(file.name) && !isHootFileName(file.name));
    if (wpilogFiles.length > 0) {
      if (wpilogBatchIdRef.current) store.addToBatch(wpilogBatchIdRef.current, wpilogFiles);
      else wpilogBatchIdRef.current = store.createBatch('wpilog', wpilogFiles);
      setWpilogQueue((prev) => [...(prev ?? []), ...wpilogFiles.map(({ file, relPath }) => ({ file, relPath }))]);
    }
    const incomingList = textIncoming;
    const batchId = store.createBatch(fromFolder ? 'folder' : 'files');
    const batchEntryIds = store.addToBatch(batchId, incomingList);
    const entryIdByFile = new Map<File, string>();
    incomingList.forEach((item, i) => {
      const eid = batchEntryIds[i];
      if (eid && !entryIdByFile.has(item.file)) entryIdByFile.set(item.file, eid);
    });
    const knownRouteExt = /\.(traj|ghostauto|path|auto|chor|wpilog)$/i;
    const batch = new Map<string, string>(fromFolder ? [] : pathTextsRef.current);
    for (const { file, relPath } of incomingList) {
      if (/\.path$/i.test(file.name)) {
        const stem = relPath.split('/').pop()!.replace(/\.path$/i, '');
        batch.set(fromFolder ? relPath : stem, await file.text());
      }
    }
    const addedRoutes: LibraryRoute[] = [];
    const addedProfiles: LibraryProfile[] = [];
    for (const { file, relPath } of incomingList) {
      if (fromFolder && !knownRouteExt.test(file.name) && !/\.json$/i.test(file.name)) continue;
      const text = await file.text();
      // Session files restore as a whole session rather than one robot.
      if (!fromFolder && isSessionFileName(relPath)) {
        try {
          const restored = deserializeSession(text);
          const ui = readSessionUi(text);
          pathTextsRef.current.clear();
          pendingProfilesRef.current = [];
          store.clear();
          wpilogBatchIdRef.current = null;
          hootBatchIdRef.current = null;
          hootPendingWpilogRef.current = false;
          setWpilogQueue(null);
          setHootQueue(null);
          setTeamAllianceQueue(null);
          resetCompareState();
          setScene({
            ...restoreSessionAlliance({
              ...restored,
              robots: withTeamPlaceholders(withColorblindPalette(restored.robots, colorblindRef.current)),
            }),
            fieldId: restored.fieldId,
            fieldVariant: restored.checks.fieldVariant,
            customField: restored.field,
            customImageUrl: undefined,
          });
          setToleranceS(restored.checks.toleranceS);
          setCheckRestoreState(restored.checks.issues.length > 0 ? restored.checks : null);
          const ids = new Set(restored.robots.map((r) => r.trajectory.id));
          setSelectedId(
            ui?.selectedId && ids.has(ui.selectedId)
              ? ui.selectedId
              : restored.robots[0]?.trajectory.id ?? null,
          );
          if (ui?.playbackRange) setPlaybackRange(ui.playbackRange);
          setInspectorMode('checks');
          playback.setPlaying(false);
          pendingRestoreT.current = ui?.t ?? 0;
          setErrors([]);
          return;
        } catch {
          nextErrors.push({ fileName: sanitizeDisplayPath(relPath), message: tr('import.notSession') });
          continue;
        }
      }
      let profile: RobotProfile | null = null;
      try {
        profile = parseRobotProfile(text, relPath);
      } catch {
        // Not JSON — let the route parsers raise their (identical) error.
      }
      if (profile) {
        const profileId = crypto.randomUUID();
        addedProfiles.push({ id: profileId, relPath, profile });
        const profEntryId = entryIdByFile.get(file);
        if (profEntryId) store.tagEntries([{ entryId: profEntryId, profileId }]);
        continue;
      }
      try {
        const traj = parsePathFile(text, relPath, (name) => {
          if (!fromFolder) return batch.get(name);
          const root = relPath.split('/')[0];
          const matches = [...batch].filter(([path]) => path.split('/')[0] === root && path.split('/').at(-1) === `${name}.path`);
          return matches.length === 1 ? matches[0]![1] : undefined;
        });
        const routeId = crypto.randomUUID();
        addedRoutes.push({ id: routeId, relPath, trajectory: traj });
        const routeEntryId = entryIdByFile.get(file);
        if (routeEntryId) store.tagEntries([{ entryId: routeEntryId, routeId }]);
      } catch (e) {
        // Folder imports tolerate bystanders (jars, images, dotfiles);
        // anything claiming a known route extension still reports honestly.
        if (fromFolder && !knownRouteExt.test(file.name)) continue;
        let detectedFormat: DetectedFormat = 'unknown';
        if (e instanceof ParseError && e.kind === 'unrecognized-format') {
          try {
            detectedFormat = detectFormat(text, relPath);
          } catch {
            detectedFormat = 'unknown';
          }
        }
        const safeFileName = sanitizeDisplayPath(file.name);
        const safeRelPath = sanitizeDisplayPath(relPath);
        const message =
          e instanceof ParseError
            ? friendlyParseError(e, safeFileName, tr, detectedFormat)
            : sanitizeImportErrorText(e instanceof Error ? e.message : String(e));
        nextErrors.push({ fileName: safeRelPath, message });
      }
    }
    // A folder that yielded nothing usable is also an answer — say so with the
    // file count instead of leaving the field untouched and unexplained.
    if (
      fromFolder &&
      addedRoutes.length === 0 &&
      addedProfiles.length === 0 &&
      nextErrors.length === 0 &&
      incomingList.length > 0 &&
      wpilogFiles.length === 0
    ) {
      nextErrors.push({
        fileName: incomingList[0]!.relPath.split('/')[0] || incomingList[0]!.file.name,
        message: tr('import.folderNoRoutes'),
      });
    }
    if (!fromFolder) pathTextsRef.current = batch;
    // Folder imports stop at the per-team alliance dialog (red book #14):
    // nothing commits until the user confirms each team's side. Cancel
    // drops the whole batch; the defaults reproduce today's import exactly.
    if (addedRoutes.length > 0 && fromFolder) {
      setTeamAllianceQueue((prev) => {
        if (prev) store.releaseBatch(prev.batchId);
        return { routes: addedRoutes, profiles: addedProfiles, batchId };
      });
      setErrors(nextErrors);
      return;
    }
    if (addedRoutes.length > 0) {
      const profiles = [...pendingProfilesRef.current, ...addedProfiles];
      const additions = robotsFromImport(addedRoutes, profiles, false, sourceRobots.length);
      bindBatchToSlots(store, batchId, additions);
      pendingProfilesRef.current = [];
      setRobots((prev) => withTeamPlaceholders(withColorblindPalette([...prev, ...additions], colorblindRef.current)));
      setSelectedId(additions[0]!.trajectory.id);
      setInspectorMode('checks');
      flash(tr('library.imported', { n: addedRoutes.length, m: addedProfiles.length }));
    } else if (!fromFolder && addedProfiles.length > 0 && sourceRobots.length > 0) {
      const targetId = selectedId ?? sourceRobots[0]!.trajectory.id;
      store.bindProfileIdsToRobot(targetId, addedProfiles.map((p) => p.id));
      store.discardUnassigned(batchId);
      setRobots((prev) => prev.map((robot) => robot.trajectory.id === targetId
        ? { ...robot, profileOptions: [...(robot.profileOptions ?? []), ...addedProfiles] }
        : robot));
      setSelectedId(targetId);
      setInspectorMode('robot');
      flash(tr('library.imported', { n: 0, m: addedProfiles.length }));
    } else if (!fromFolder && addedProfiles.length > 0) {
      pendingProfilesRef.current.push(...addedProfiles);
      flash(tr('library.imported', { n: 0, m: addedProfiles.length }));
    } else {
      store.discardUnassigned(batchId);
      if (fromFolder && !addedRoutes.length && !nextErrors.length && incomingList.length > 0 && wpilogFiles.length === 0) {
        nextErrors.push({ fileName: incomingList[0]?.relPath.split('/')[0] ?? '', message: tr('import.folderNoRoutes') });
      }
    }
    setErrors(nextErrors);
  }, [tr, flash, sourceRobots.length, selectedId, setRobots, setScene, setT, playback.setPlaying]);

  /**
   * Confirmed wpilog extractions join the route pipeline exactly like parsed
   * text formats: one batch commit (one undo step), failures reported
   * without dropping the successes.
   */
  const finishWpilogImport = useCallback((result: WpilogImportResult) => {
    setWpilogQueue(null);
    const store = importOriginalsRef.current;
    const wpBatch = wpilogBatchIdRef.current;
    const hBatch = hootBatchIdRef.current;
    const addedRoutes: LibraryRoute[] = result.routes.map((route) => ({
      id: crypto.randomUUID(),
      relPath: route.relPath,
      trajectory: route.trajectory,
    }));
    const failures = result.failures.map((failure) => ({
      fileName: sanitizeDisplayPath(failure.relPath),
      message: sanitizeImportErrorText(failure.message),
    }));
    if (addedRoutes.length > 0) {
      const fromFolder = addedRoutes.some((route) => route.relPath.includes('/'));
      const additions = robotsFromImport(addedRoutes, [], fromFolder, sourceRobots.length);
      const ids = [wpBatch, hBatch].filter((x): x is ImportBatchId => x !== null);
      store.bindBatchToImportResults(ids, additions);
      for (const robot of additions) {
        store.bindRouteIdsToRobot(robot.trajectory.id, (robot.routeOptions ?? []).map((o) => o.id));
      }
      setRobots((prev) => withTeamPlaceholders(withColorblindPalette([...prev, ...additions], colorblindRef.current)));
      setSelectedId(additions[0]!.trajectory.id);
      setInspectorMode('checks');
      flash(tr('library.imported', { n: addedRoutes.length, m: 0 }));
    }
    for (const id of [wpBatch, hBatch]) if (id) store.discardUnassigned(id);
    wpilogBatchIdRef.current = null;
    hootBatchIdRef.current = null;
    hootPendingWpilogRef.current = false;
    setErrors((prev) => [...prev, ...failures]);
  }, [tr, flash, sourceRobots.length, setRobots]);

  /**
   * Converted .hoot products join the pending WPILOG selection queue exactly
   * like hand-picked .wpilog files (from here on, one code path); conversion
   * failures report through the import banner. Cancel is a quiet exit — no
   * error entry, nothing queued. Linking the converted .wpilog relPaths to
   * the raw .hoot batch ensures the original .hoot bytes ride into the
   * exported solution package (#437).
   */
  const finishHootImport = useCallback((outcome: {
    converted: Array<{ relPath: string; file: File }>;
    failures: Array<{ relPath: string; message: string }>;
  }) => {
    setHootQueue(null);
    const store = importOriginalsRef.current;
    if (outcome.converted.length > 0) {
      if (hootBatchIdRef.current) store.addHootConversions(hootBatchIdRef.current, outcome.converted);
      hootPendingWpilogRef.current = true;
      setWpilogQueue((prev) => [
        ...(prev ?? []),
        ...outcome.converted.map(({ file, relPath }) => ({ file, relPath })),
      ]);
    } else if (outcome.failures.length > 0 && !hootPendingWpilogRef.current) {
      if (hootBatchIdRef.current) store.releaseBatch(hootBatchIdRef.current);
      hootBatchIdRef.current = null;
    }
    if (outcome.failures.length > 0) {
      setErrors((prev) => [
        ...prev,
        ...outcome.failures.map((failure) => ({
          fileName: sanitizeDisplayPath(failure.relPath),
          message: sanitizeImportErrorText(failure.message),
        })),
      ]);
    }
  }, []);

  /**
   * Confirmed per-team alliance choices commit the folder import: one robot
   * slot per team folder, `setTeamAlliance` applies the choice through the
   * import layer (red = authored-from-the-red-wall, geometry lands on the
   * red half), and the explicit flag rides the slot for classification,
   * display and later correction on the card.
   */
  const commitTeamAllianceImport = useCallback((choices: Record<string, Alliance>) => {
    const queue = teamAllianceQueue;
    if (!queue) return;
    setTeamAllianceQueue(null);
    const rootOf = (route: LibraryRoute) => (route.relPath.includes('/') ? route.relPath.split('/')[0]! : route.id);
    const additions = robotsFromImport(queue.routes, queue.profiles, true, sourceRobots.length)
      .map((robot) => setTeamAlliance(robot, choices[rootOf(robot.routeOptions![0]!)] ?? 'blue', field));
    bindBatchToSlots(importOriginalsRef.current, queue.batchId, additions);
    setRobots((prev) => withTeamPlaceholders(withColorblindPalette([...prev, ...additions], colorblindRef.current)));
    setSelectedId(additions[0]!.trajectory.id);
    setInspectorMode('checks');
    flash(tr('library.imported', { n: queue.routes.length, m: queue.profiles.length }));
  }, [teamAllianceQueue, sourceRobots.length, field, setRobots, tr, flash]);

  /** Card-side correction (red book #14): one history step, geometry flips
   *  relative to the slot's current flag — never twice. */
  const setRobotTeamAlliance = useCallback((id: string, alliance: Alliance) => {
    setRobots((prev) => prev.map((robot) => (robot.trajectory.id === id ? setTeamAlliance(robot, alliance, field) : robot)));
  }, [field, setRobots]);

  /**
   * Folder picker result, with every silent exit removed. Before this handler
   * existed, `if (files?.length)` swallowed both "the engine handed back the
   * folder but never expanded it" and "the folder held nothing parseable", so
   * pressing Open looked like a dead button.
   */
  const onFolderPicked = useCallback(async (list: File[]) => {
    // The property is '' in browsers that support it and simply absent in
    // others, so never assume it exists.
    const rootOf = (f: File) => (f.webkitRelativePath ?? '').split('/')[0] || f.name;
    if (list.length === 0) {
      setErrors([{ fileName: tr('library.importFolder'), message: tr('import.emptyFolder') }]);
      return;
    }
    if (!list.some((f) => f.webkitRelativePath)) {
      setErrors([{
        fileName: rootOf(list[0]!),
        message: tr('import.folderNotExpanded'),
      }]);
      return;
    }
    await importFiles(list, { fromFolder: true });
  }, [importFiles, tr]);

  /** Imported profiles also belong to one team. */
  const applyProfile = useCallback((robotId: string, profileId: string) => {
    setRobots((prev) => prev.map((robot) => {
      if (robot.trajectory.id !== robotId) return robot;
      const entry = robot.profileOptions?.find((profile) => profile.id === profileId);
      if (!entry) return robot;
      // §6.6: geometry always applies; a dynamics-carrying profile also
      // regenerates PathPlanner timelines against the real robot — through
      // the same core entry as upload and folder import, so the whole route
      // library (and every sequence resolving through it) is re-timed, not
      // just the current route.
      return { ...applyProfileToRobot(robot, entry.profile), profileId: entry.id };
    }));
  }, [setRobots]);

  /**
   * settings.json upload (red book §6.6 entrance ②, post-hoc card import):
   * parse + validate through core, then apply coherently to the robot and
   * its whole route library. Only a real successful application removes the
   * upload action — cancel, corrupt or unrelated JSON leaves it in place.
   */
  const applySettingsFile = useCallback(async (robotId: string, file: File) => {
    let text: string;
    try {
      text = await file.text();
    } catch {
      flash(tr('robots.settingsUnreadable'), 'error');
      return;
    }
    let profile: RobotProfile | null;
    try {
      profile = parseRobotProfile(text, file.name);
    } catch (e) {
      const message = e instanceof ParseError && e.kind === 'invalid-json'
        ? tr('import.invalidJson')
        : tr('robots.settingsNotProfile');
      flash(message, 'error');
      return;
    }
    if (!profile) {
      flash(tr('robots.settingsNotProfile'), 'error');
      return;
    }
    setRobots((prev) => prev.map((robot) => (
      robot.trajectory.id === robotId ? applyUploadedProfile(robot, profile, file.name) : robot
    )));
    importOriginalsRef.current.setRobotSettings(robotId, file);
    flash(tr('robots.settingsApplied', { name: profile.name }));
  }, [flash, tr, setRobots]);

  // Whole-window drag & drop; folders are walked recursively.
  useEffect(() => {
    const over = (e: DragEvent) => {
      e.preventDefault();
    };
    const drop = (e: DragEvent) => {
      e.preventDefault();
      const dt = e.dataTransfer;
      if (!dt) return;
      void (async () => {
        const collected = dt.items ? await filesFromDataTransfer(dt.items) : null;
        if (collected && collected.length > 0) {
          void importFiles(collected);
          return;
        }
        if (dt.files.length) void importFiles(dt.files);
      })();
    };
    window.addEventListener('dragover', over);
    window.addEventListener('drop', drop);
    return () => {
      window.removeEventListener('dragover', over);
      window.removeEventListener('drop', drop);
    };
  }, [importFiles]);

  const updateRobot = useCallback((id: string, patch: Partial<SessionTrajectory>) => {
    setRobots((prev) => withTeamPlaceholders(prev.map((r) => r.trajectory.id === id
      ? { ...r, ...patch, trajectory: patch.trajectory
        ? { ...r.trajectory, teamNumber: patch.trajectory.teamNumber, displayName: patch.trajectory.displayName }
        : r.trajectory }
      : r)));
  }, []);

  // Team display order (2026-10-08): one reshuffled robots array is the
  // single truth both the robot list and the timeline read; the move rides
  // the session history (undo/redo, autosave, .pb round trip all follow),
  // and moveTeamOrder itself is the only reordering code. Playback,
  // selection and every timing field are untouched — slots move by identity.
  // Colors are the exception (2026-10-10): they are pinned to positions, so
  // moveTeamOrder recolors palette slots after the reshuffle — the active
  // palette flag rides along through colorblindRef.
  const moveTeam = useCallback((id: string, targetId: string, edge: 'before' | 'after') => {
    setRobots((prev) => moveTeamOrder(prev, id, targetId, edge, colorblindRef.current));
  }, [setRobots]);
  const teamOrder: TeamOrderUI = useMemo(() => ({
    ids: robots.map((robot) => robot.trajectory.id),
    onMove: moveTeam,
  }), [robots, moveTeam]);

  const selectRobot = useCallback((id: string) => {
    setSelectedId(id);
    // Switching to a robot IS the intent to look at it (user 2026-10-08):
    // if it was hidden, the selection itself unhides it — otherwise the
    // click seems to do nothing and the user must find the eye toggle.
    // An already-visible robot touches NOTHING: setRobots is the session
    // history's setter, and a no-op rewrite would spend an undo step.
    setRobots((prev) => prev.some((r) => r.trajectory.id === id && !r.visible)
      ? prev.map((r) => (r.trajectory.id === id ? { ...r, visible: true } : r))
      : prev);
    setInspectorMode('robot');
    setCompareOpen(false);
  }, []);
  // Double-clicking a team's timeline row enters that team's arrangement
  // editing directly; leaving is a click anywhere outside the surface.
  // Entering is a view change and must not stop the transport (user
  // 2026-10-07, same rule as the 16.12 view switches).
  const openSequenceFor = useCallback((id: string) => {
    composerTriggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    selectRobot(id);
    setComposerOpen(true);
  }, [selectRobot, setComposerOpen]);
  const closeComposer = useCallback(() => {
    setComposerOpen(false);
    const trigger = composerTriggerRef.current;
    composerTriggerRef.current = null;
    if (trigger?.isConnected) trigger.focus();
    else composeButtonRef.current?.focus();
  }, [setComposerOpen]);
  const selectedRobot = robots.find((r) => r.trajectory.id === selectedId) ?? robots[0];

  // Plan vs. Log candidates: read-only projection over already-imported plans
  // and logs (including multi-route team libraries) plus any temporary
  // compare-only WPILOG extractions. Never duplicates robots into the session.
  const { planCandidates, logCandidates } = useMemo(() => {
    type CompareCandidate = {
      key: string;
      label: string;
      trajectory: Trajectory;
      startDelayS: number;
      sourceKind: 'session-robot' | 'session-route' | 'compare-log';
    };
    const plans: CompareCandidate[] = [];
    const logs: CompareCandidate[] = [];
    for (const robot of robots) {
      const team = robotIdentity(robot.trajectory);
      const route = displayName(robot.trajectory);
      const label = team && team !== route ? `${team} · ${route}` : route;
      const primary: CompareCandidate = {
        key: `robot:${robot.trajectory.id}`,
        label,
        trajectory: robot.trajectory,
        startDelayS: robot.startDelayS,
        sourceKind: 'session-robot',
      };
      if (robot.trajectory.source === 'wpilog') logs.push(primary);
      else plans.push(primary);

      const options = robot.routeOptions ?? [];
      for (const opt of options) {
        if (robot.routeId === opt.id || sameRouteTrajectory(opt.trajectory, robot.trajectory)) continue;
        const optName = routeLabel(opt, options);
        const optLabel = team && team !== optName ? `${team} · ${optName}` : optName;
        const entry: CompareCandidate = {
          key: `route:${robot.trajectory.id}:${opt.id}`,
          label: optLabel,
          trajectory: opt.trajectory,
          startDelayS: robot.startDelayS,
          sourceKind: 'session-route',
        };
        if (opt.trajectory.source === 'wpilog') logs.push(entry);
        else plans.push(entry);
      }
    }
    for (const temp of compareLogs) {
      const traj = applyAllianceChange(temp.trajectory, alliance, field);
      logs.push({
        key: `compare-log:${temp.id}`,
        label: `${displayName(traj)} · ${compareText(lang, 'entry.tempLogTag')}`,
        trajectory: traj,
        startDelayS: 0,
        sourceKind: 'compare-log',
      });
    }
    return { planCandidates: plans, logCandidates: logs };
  }, [robots, compareLogs, alliance, field, lang]);

  const activeComparePlan = useMemo(() => {
    if (comparePlanKey) {
      const found = planCandidates.find((c) => c.key === comparePlanKey);
      if (found) return found;
    }
    if (selectedRobot && selectedRobot.trajectory.source !== 'wpilog') {
      const match = planCandidates.find((c) => c.key === `robot:${selectedRobot.trajectory.id}`);
      if (match) return match;
    }
    return planCandidates[0] ?? null;
  }, [comparePlanKey, planCandidates, selectedRobot]);

  const activeCompareLog = useMemo(() => {
    if (compareLogKey) {
      const found = logCandidates.find((c) => c.key === compareLogKey);
      if (found) return found;
    }
    if (selectedRobot && selectedRobot.trajectory.source === 'wpilog') {
      const match = logCandidates.find((c) => c.key === `robot:${selectedRobot.trajectory.id}`);
      if (match) return match;
    }
    return logCandidates[0] ?? null;
  }, [compareLogKey, logCandidates, selectedRobot]);

  const compareResult = useMemo(
    () => (compareOpen && activeComparePlan && activeCompareLog
      ? comparePlanVsLog(activeComparePlan.trajectory, activeCompareLog.trajectory, {
          logTimeOffsetS: compareOffsetS,
          autoAlignTime: compareAutoAlign,
        })
      : null),
    [compareOpen, activeComparePlan, activeCompareLog, compareOffsetS, compareAutoAlign],
  );

  const compareTranslator = useMemo(() => createCompareTranslator(lang), [lang]);

  const selectComparePlan = useCallback((key: string) => {
    setComparePlanKey(key);
    setCompareOffsetS(0);
    setCompareAutoAlign(false);
  }, []);

  const selectCompareLog = useCallback((key: string) => {
    setCompareLogKey(key);
    setCompareOffsetS(0);
    setCompareAutoAlign(false);
  }, []);

  const finishCompareWpilogImport = useCallback((result: WpilogImportResult) => {
    setCompareWpilogQueue(null);
    if (result.routes.length > 0) {
      const added = result.routes.map((route) => ({
        id: crypto.randomUUID(),
        relPath: route.relPath,
        trajectory: route.trajectory,
      }));
      setCompareLogs((prev) => [...prev, ...added]);
      setCompareLogKey(`compare-log:${added[0]!.id}`);
      setCompareOffsetS(0);
      setCompareAutoAlign(false);
    }
    if (result.failures.length > 0) {
      setErrors((prev) => [
        ...prev,
        ...result.failures.map((failure) => ({
          fileName: sanitizeDisplayPath(failure.relPath),
          message: sanitizeImportErrorText(failure.message),
        })),
      ]);
    }
  }, []);

  const jumpFromCompare = useCallback((planTimeS: number) => {
    if (!activeComparePlan) return;
    playback.setPlaying(false);
    setT(Math.max(0, planTimeS + activeComparePlan.startDelayS));
  }, [activeComparePlan, playback.setPlaying, setT]);
  // , / . cycle the robot selection in session order (keyboard pass) — the
  // same selectRobot the cards and timeline rows call, inspector included.
  const stepRobot = useCallback((dir: number) => {
    if (robots.length === 0) return;
    const current = robots.findIndex((r) => r.trajectory.id === (selectedRobot?.trajectory.id ?? ''));
    const next = robots[(Math.max(0, current) + dir + robots.length) % robots.length]!;
    selectRobot(next.trajectory.id);
  }, [robots, selectedRobot, selectRobot]);
  // Arrangement edits share the source store with playback, checks and autosave.
  const sourceSelectedRobot = sourceRobots.find((robot) => robot.trajectory.id === selectedRobot?.trajectory.id);
  const sequenceJoins = useMemo(() => sourceSelectedRobot ? checkSequenceJoins(sourceSelectedRobot) : [], [sourceSelectedRobot]);
  /* Onboarding tour (2026-10-07 plan §3): tasks are marked only while the
     example session is active — the ref re-binds the fresh closure every
     render so the stable action callbacks below can mark without each
     carrying the whole scene as a dependency. */
  const tour = useTourProgress();
  const tourMarkRef = useRef<(id: TourTaskId) => void>(() => {});
  tourMarkRef.current = (id) => { if (hasExample) tour.mark(id); };

  const editSequence = useCallback((segments: AutoSequenceSegment[]) => {
    if (!sourceSelectedRobot) return;
    tourMarkRef.current('plan');
    const id = sourceSelectedRobot.trajectory.id;
    setRobots((previous) => previous.map((robot) => {
      if (robot.trajectory.id !== id) return robot;
      const view = sequenceViewFor(robot);
      if (sameClipLayout(clipsFor(view.segments, view.routes), clipsFor(segments, view.routes))) return robot;
      const next = applySequenceSegments(robot, segments);
      const firstRouteId = segments[0]?.routeId;
      return firstRouteId && robot.routeOptions?.some((option) => option.id === firstRouteId)
        ? { ...next, routeId: firstRouteId } : next;
    }));
  }, [sourceSelectedRobot, setRobots]);
  const jumpToSeam = useCallback((time: number) => {
    playback.setPlaying(false);
    setT(time);
  }, [playback.setPlaying, setT]);





  /**
   * Per-team left/right mirror (user-approved, 2026-10-05): the flag lives on
   * the slot and the alliance view derives it, so imported samples stay
   * untouched, the toggle is an involution, undo/redo follow the ordinary
   * history, and routes added to the team inherit the state.
   * User request 2026-10-06: it is a view switch, not a transport control —
   * an ongoing playback keeps running (the pause that used to hide the pose
   * swap is gone, same as alliance / field / artwork / 2D-3D switches).
   */
  const toggleMirror = useCallback((id: string) => {
    tourMarkRef.current('mirror');
    setRobots((prev) => prev.map((r) => r.trajectory.id === id ? { ...r, mirrored: !(r.mirrored === true) } : r));
  }, [setRobots]);
  const mirroredIds = useMemo(
    () => new Set(robots.filter((r) => r.mirrored === true).map((r) => r.trajectory.id)),
    [robots],
  );

  /**
   * Context-menu removal (2026-10-05): one history step covering the robots,
   * the slot's unsaved draft and the composer if it was editing that slot.
   * Only the session slot goes — the source files on disk are never touched.
   */
  const removeSlot = useCallback((id: string) => {
    change((prev) => {
      const robots = prev.robots.filter((r) => r.trajectory.id !== id);
      return {
        ...prev,
        robots,
        drafts: Object.fromEntries(Object.entries(prev.drafts).filter(([key]) => key !== id)),
        composerOpen: prev.composerOpen && robots.length > 0,
      };
    });
    importOriginalsRef.current.releaseRobot(id);
    setSelectedId((current) => (current === id ? null : current));
  }, [change]);

  // Keep bound originals pruned to currently live slots across undo/redo/remove.
  const robotMembershipKey = robots.map((r) => r.trajectory.id).join('\n');
  useEffect(() => {
    importOriginalsRef.current.pruneRobots(robotMembershipKey ? robotMembershipKey.split('\n') : []);
  }, [robotMembershipKey]);

  const saveSession = useCallback(() => {
    // The hosted website is a viewer: it must not write session files. Dropping
    // the menu item was not enough — the web accelerator below calls this
    // directly, so pathblender.pages.dev downloaded a .pb on ⌘S/Ctrl+S with no
    // button anywhere. Gated at the function so no caller can reintroduce it.
    if (VIEWER_ONLY) return;
    const file = JSON.parse(
      serializeSession(sessionRobots, fieldId, fieldId === CUSTOM_FIELD_ID ? field : undefined, { checkConditions }),
    ) as Record<string, unknown>;
    file.ui = { selectedId, t, playbackRange };
    void saveText(
      `session-${new Date().toISOString().slice(0, 10)}${SESSION_EXT}`,
      // The filter extension must BE the session extension: macOS save
      // panels append the active filter's extension, so 'json' turned the
      // suggested "session-DATE.pb" into "…pb.json" on disk — a name
      // isSessionFileName rejects, making every ⌘S session impossible to
      // reopen (found driving the desktop save/reopen flow 2026-11-05).
      SESSION_EXT.slice(1),
      JSON.stringify(file, null, 2),
    );
  }, [sessionRobots, fieldId, field, checkConditions, selectedId, t, playbackRange]);

  const macDesktop = IS_DESKTOP && (
    document.body.classList.contains('desktop-macos')
    || /Macintosh/.test(navigator.userAgent)
  );

  // ⌘Z / Ctrl+Z undo, Shift+Z or Ctrl+Y = redo (restored 2026-10-04). Ignored
  // while an input, select, textarea or modal owns focus, and skipped on macOS
  // desktop where the native menu bar claims ⌘Z / ⇧⌘Z via pb-menu-*.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (macDesktop || e.isComposing || e.altKey || (!e.metaKey && !e.ctrlKey)) return;
      const element = e.target instanceof Element ? e.target : null;
      if (element?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]') || document.querySelector('[aria-modal="true"]')) return;
      const k = e.key.toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) redoSession(); else undoSession();
      } else if (k === 'y' && e.ctrlKey && !e.metaKey && !e.shiftKey) {
        e.preventDefault();
        redoSession();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [macDesktop, undoSession, redoSession]);

  // Workspace keyboard shortcuts (2026-10-06 keyboard pass). Scopes:
  // letters/digits act on the workspace only when no text field owns them,
  // no modal is open and the composer is closed (it owns its keys); ? opens
  // the shortcut help from anywhere. Each maps onto the SAME handler its
  // button calls. Single-shot keys ignore key repeat; view/playback
  // continuous keys live in the canvases and the playback hook.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return;
      // A modal dialog owns the whole keyboard — no workspace keys beneath it.
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      if (e.key === '?' && !e.repeat) {
        e.preventDefault();
        setShowHelp(true);
        return;
      }
      if (composerOpen) return;
      const el = e.target instanceof Element ? e.target : null;
      if (el?.closest('input, select, textarea, [contenteditable="true"]')) return;
      if (!hasRobots || e.repeat) return;
      const selected = selectedRobot?.trajectory.id;
      if (!selected) return;
      if (e.code === 'Comma' && !e.shiftKey) {
        e.preventDefault();
        stepRobot(-1);
      } else if (e.code === 'Period' && !e.shiftKey) {
        e.preventDefault();
        stepRobot(1);
      } else if (e.key === 'e' || e.key === 'E') {
        e.preventDefault();
        openSequenceFor(selected);
      } else if (e.key === 'h' || e.key === 'H') {
        e.preventDefault();
        const robot = robots.find((r) => r.trajectory.id === selected);
        if (robot) updateRobot(selected, { visible: !robot.visible });
      } else if (e.key === 'm' || e.key === 'M') {
        e.preventDefault();
        toggleMirror(selected);
      } else if ((e.key === 'v' || e.key === 'V') && field3dAvailable) {
        e.preventDefault();
        setViewPref(!view3D);
      } else if (e.key === '0') {
        e.preventDefault();
        resetView();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
    // stepRobot reads only `robots` + selection; it is defined below and
    // stable per render, so the full dependency list covers it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [composerOpen, hasRobots, robots, selectedRobot, updateRobot, toggleMirror, openSequenceFor, setViewPref, resetView, view3D, field3dAvailable]);

  // Escape returns from the composer even when focus is OUTSIDE it (the
  // composer's own handler covers focus inside; this is the safety net for
  // focus on body or a control the composer does not contain). A modal
  // dialog owns the top layer and wins.
  useEffect(() => {
    if (!composerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"], dialog[open]')) return;
      e.preventDefault();
      closeComposer();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [composerOpen, closeComposer]);

  // Session-dirty guard (update safety gate, red book §7.1): the main
  // window owns the session, so it owns the dirty computation — the pure
  // state machine is fed by saveAutosave's outcome and reports to the Rust
  // fail-closed flag (set_update_guard). Dirty means only an unpersisted
  // scene edit or an autosave that failed in both shapes. The browser build
  // stays inert: the send no-ops without the desktop marker.
  const sessionGuard = useRef<SessionGuard | null>(null);
  if (sessionGuard.current === null) {
    sessionGuard.current = createSessionGuard((dirty) => {
      if (!IS_DESKTOP) return Promise.resolve();
      return import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('set_update_guard', { dirty }));
    });
  }
  // The mount-time restore drives the scene-op save below once; that pass
  // is a restore, not a user edit (a non-empty session is not dirty).
  const restoreReporting = useRef(false);

  // Launch continuity (user report 2026-10-02: quitting in 3D reopened to
  // the welcome page — the 3D pref was honored but only after a fresh
  // import). Restore the autosaved session once on mount; a desktop
  // open-with file that arrives later simply replaces whatever this restored.
  useEffect(() => {
    const restored = loadAutosave();
    if (!restored) return;
    restoreReporting.current = true;
    const apply = (robots: typeof restored.robots) => {
      importOriginalsRef.current.clear();
      wpilogBatchIdRef.current = null;
      hootBatchIdRef.current = null;
      hootPendingWpilogRef.current = false;
      setScene({
        ...restoreSessionAlliance({
          ...restored,
          robots: withTeamPlaceholders(withColorblindPalette(robots, colorblindRef.current)),
        }),
        fieldId: restored.fieldId,
        fieldVariant: restored.checks.fieldVariant,
        customField: restored.field,
        customImageUrl: undefined,
      });
      setToleranceS(restored.checks.toleranceS);
      setCheckRestoreState(restored.checks.issues.length > 0 ? restored.checks : null);
      // Reopen exactly where the user left (2026-10-04): saved selection
      // (validated — a refreshed example robot may have carried the old id
      // away), playback range, and the playhead. The playhead goes through
      // pendingRestoreT because setT clamps against the current duration,
      // which is still 0 in this mount render.
      const ids = new Set(robots.map((r) => r.trajectory.id));
      setSelectedId(
        restored.ui?.selectedId && ids.has(restored.ui.selectedId)
          ? restored.ui.selectedId
          : robots[0]?.trajectory.id ?? null,
      );
      if (restored.ui?.playbackRange) setPlaybackRange(restored.ui.playbackRange);
      pendingRestoreT.current = restored.ui?.t ?? 0;
    };
    // A restored example is whatever the demo looked like when it was saved;
    // swap in the current example set so a relaunch shows today's demo (the
    // lazy import keeps the 1.6 MB of route text off sessions without one).
    if (restored.robots.some(isExampleRobot)) {
      void import('./welcome-example').then(({ createWelcomeExample }) => {
        apply(refreshExampleRobots(restored.robots, createWelcomeExample().robots));
      });
      return;
    }
    apply(restored.robots);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, []);

  // Playhead waiting for its duration: the restore effect runs while the
  // scene is still empty (duration 0), where setT would clamp to 0.
  const pendingRestoreT = useRef<number | null>(null);
  useEffect(() => {
    if (pendingRestoreT.current === null || duration === 0) return;
    setT(pendingRestoreT.current);
    pendingRestoreT.current = null;
  }, [duration, setT]);

  // First guard report: a restored or empty session starts clean — the
  // Rust flag is fail-closed until this lands, so a page that never gets
  // further never unblocks installs by accident.
  useEffect(() => {
    sessionGuard.current?.sync();
  }, []);

  // Persist completed scene operations even while the playback clock runs.
  // Skip the initial empty render so the mount-time restore owns that pass.
  const lastSavedScene = useRef({ sessionRobots, fieldId, field, fieldVariant, toleranceS, selectedId, playbackRange });
  const latestSessionUi = useRef({ selectedId, t, playbackRange });
  latestSessionUi.current = { selectedId, t, playbackRange };
  useEffect(() => {
    const previous = lastSavedScene.current;
    if (
      previous.sessionRobots === sessionRobots &&
      previous.fieldId === fieldId &&
      previous.field === field &&
      previous.fieldVariant === fieldVariant &&
      previous.toleranceS === toleranceS &&
      previous.selectedId === selectedId &&
      previous.playbackRange === playbackRange
    ) return;
    lastSavedScene.current = { sessionRobots, fieldId, field, fieldVariant, toleranceS, selectedId, playbackRange };
    if (restoreReporting.current) {
      // Restore pass: report the save outcome only. A failed restore-time
      // save is still dirty (the data is not on disk); a healthy one stays
      // clean — transiently reporting dirty would block updates on every
      // relaunch of a non-empty session.
      restoreReporting.current = false;
      sessionGuard.current?.autosaveDone(saveAutosave(sessionRobots, fieldId, fieldId === CUSTOM_FIELD_ID ? field : undefined, latestSessionUi.current, checkConditions));
      return;
    }
    sessionGuard.current?.edit();
    sessionGuard.current?.autosaveDone(saveAutosave(sessionRobots, fieldId, fieldId === CUSTOM_FIELD_ID ? field : undefined, latestSessionUi.current, checkConditions));
  }, [sessionRobots, fieldId, field, fieldVariant, toleranceS, checkConditions, selectedId, playbackRange]);

  // Keep the autosave current (debounced; removing the last robot clears
  // the slot so the next launch opens on the welcome page again). The ui
  // slot makes the reopen land where the user left: selection, playhead
  // and playback range ride along with the robots.
  useEffect(() => {
    const id = setTimeout(
      () => {
        // Playhead-only saves are accepted-stale by design: never edit()
        // here — the debounce resets every frame during playback, so
        // marking it dirty would block updates for an entire playback.
        sessionGuard.current?.autosaveDone(saveAutosave(sessionRobots, fieldId, fieldId === CUSTOM_FIELD_ID ? field : undefined, { selectedId, t, playbackRange }, checkConditions));
      },
      600,
    );
    return () => clearTimeout(id);
  }, [sessionRobots, fieldId, field, fieldVariant, toleranceS, checkConditions, selectedId, t, playbackRange]);

  // The debounce never fires between the last edit and an abrupt close, so
  // unload flushes synchronously. Desktop measures differently: WKWebView
  // fires neither `beforeunload` nor a Tauri `onCloseRequested` when the app
  // is quit (checked against the WebKit store on disk twice, 2026-10-06 —
  // a clean Cmd+Q produces no write at all). That is acceptable because the
  // scene-op save above is immediate: paths, arrangement, colour, visibility
  // and delay are on disk the moment they change. Only the playhead can be up
  // to one debounce window stale, and there is no desktop hook to close it.
  const autosaveFlush = useRef<() => void>(() => {});
  autosaveFlush.current = () => sessionGuard.current?.autosaveDone(saveAutosave(sessionRobots, fieldId, fieldId === CUSTOM_FIELD_ID ? field : undefined, { selectedId, t, playbackRange }, checkConditions));
  useEffect(() => {
    const flush = () => autosaveFlush.current();
    window.addEventListener('beforeunload', flush);
    return () => window.removeEventListener('beforeunload', flush);
  }, []);

  // PNG export was removed for good (user decision 2026-10-05, recorded in
  // the deletion ledger) — do not re-add it. GIF stays.
  const exportGif = useCallback(() => {
    if (view3D) {
      flash(tr('toast.gifOnly2d'));
      return;
    }
    flash(tr('toast.gifRendering'));
    canvasRef.current?.exportGif((ok) => flash(tr(ok ? 'toast.gifSaved' : 'toast.gifFailed'), ok ? 'ok' : 'error'));
  }, [view3D, flash, tr]);

  // Channel-switch checks (the menu's "Check for Updates" no longer routes
  // here — it opens the settings window's Updates section instead, see
  // openPreferencesOnUpdates). The Rust shell owns the channel→feed mapping
  // and Linux DEB/RPM package policy (get_update_support / check_update);
  // feed unreachable reports 'failed', unsupported DEB/RPM packages report
  // 'unsupported' with zero AppImage downloads or installs.
  const [updateSupport, setUpdateSupport] = useState<UpdateSupport | null>(null);
  const updateSupportRef = useRef<UpdateSupport | null>(null);
  const updateCheckSeqRef = useRef(0);
  useEffect(() => {
    if (!IS_DESKTOP) return;
    let cancelled = false;
    void getUpdateSupport().then((support) => {
      if (cancelled) return;
      updateSupportRef.current = support;
      setUpdateSupport(support);
    });
    return () => { cancelled = true; };
  }, []);

  const checkForUpdates = useCallback(
    (ch: UpdateChannel = updateChannel) => {
      if (!IS_DESKTOP) return;
      const knownSupport = updateSupportRef.current;
      if (knownSupport && !knownSupport.supported) {
        flash(
          tr('updates.unsupportedLinuxPackage', { format: formatPackageLabel(knownSupport.packageFormat) }),
          'error',
          5000,
        );
        return;
      }
      const seq = ++updateCheckSeqRef.current;
      void runUpdateCheck(ch, (e) => {
        if (e.kind === 'unsupported') {
          const nextSupport: UpdateSupport = {
            supported: false,
            packageFormat: e.packageFormat,
            releasesUrl: e.releasesUrl,
          };
          updateSupportRef.current = nextSupport;
          setUpdateSupport(nextSupport);
          flash(
            tr('updates.unsupportedLinuxPackage', { format: formatPackageLabel(e.packageFormat) }),
            'error',
            5000,
          );
          return;
        }
        if (seq !== updateCheckSeqRef.current) return;
        if (e.kind === 'found') flash(tr('updates.downloading', { v: e.version }));
        else if (e.kind === 'upToDate') flash(tr('updates.upToDate'));
        else if (e.kind === 'blocked') flash(tr('updates.blocked'), 'error');
        else if (e.kind === 'failed') flash(tr('updates.failed'), 'error');
        // 'installed' — the relaunch is already in flight; nothing left to say.
      });
    },
    [flash, tr, updateChannel],
  );

  // Channel switches from any window (in-app modal here, or the ⌘, prefs
  // window via the pref bridge — broadcasts self-deliver too) immediately
  // check the newly selected channel's feed. The event carries the value,
  // so no stale-closure race with the state update.
  const checkRef = useRef(checkForUpdates);
  useEffect(() => {
    checkRef.current = checkForUpdates;
  }, [checkForUpdates]);
  useEffect(
    () =>
      listenPrefs((key, v) => {
        if (v === 'beta' || v === 'stable') {
          if (key === 'updateChannel') checkRef.current(v);
        }
      }),
    [],
  );

  const clearAll = useCallback(() => {
    exampleRequest.current += 1;
    setExampleLoading(false);
    setRobots([]);
    pathTextsRef.current.clear();
    pendingProfilesRef.current = [];
    importOriginalsRef.current.clear();
    wpilogBatchIdRef.current = null;
    hootBatchIdRef.current = null;
    hootPendingWpilogRef.current = false;
    setCheckRestoreState(null);
    setErrors([]);
    setT(0);
    playback.setPlaying(false);
    setSelectedId(null);
    setComposerOpen(false);
    resetCompareState();
  }, [setT, setRobots, playback.setPlaying, setComposerOpen, resetCompareState]);
  // Desktop: native menu commands and visible buttons share the same
  // handlers — the binding lives with the menu block near the end of this
  // component, driven by the shared menu spec (menu-spec.ts).

  // Desktop open-with: the shell evals a `pb-open-files` CustomEvent with
  // [name, base64] pairs (launch-argument files and native-picker imports
  // both arrive here — push-only, no privileged channel; ADR-0003).
  useEffect(() => {
    const deliver = (pairs: unknown) => {
      if (!Array.isArray(pairs)) return;
      const files = pairs
        .filter((p): p is [string, string] => Array.isArray(p) && typeof p[0] === 'string' && typeof p[1] === 'string')
        .map(([name, b64]) => {
          const bin = atob(b64);
          const bytes = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
          return new File([bytes], name);
        });
      if (files.length) void Promise.resolve(importFiles(files)).catch(() => undefined);
    };
    const onOpen = (e: Event) => {
      delete (window as { __pbOpenPayload?: unknown }).__pbOpenPayload;
      deliver((e as CustomEvent).detail);
    };
    window.addEventListener('pb-open-files', onOpen);
    // The shell may have delivered before React mounted — consume the stash.
    // A service-worker recovery reload keeps the same one-shot payload in
    // sessionStorage; remove it before importing so it cannot arrive twice.
    const w = window as { __pbOpenPayload?: unknown };
    let stash = w.__pbOpenPayload;
    let recovered: string | null = null;
    try {
      recovered = sessionStorage.getItem('pb.open-files-recovery.v1');
      sessionStorage.removeItem('pb.open-files-recovery.v1');
    } catch {
      recovered = null;
    }
    if (!stash && recovered) {
      try {
        stash = JSON.parse(recovered);
      } catch {
        stash = undefined;
      }
    }
    if (stash) {
      delete w.__pbOpenPayload;
      deliver(stash);
    }
    return () => window.removeEventListener('pb-open-files', onOpen);
  }, [importFiles]);

  // Keep the native menu's language in sync with the in-app preference —
  // handled by the full `set_menu` push in the menu block (the spec carries
  // the labels, so the shell needs no language tables of its own).

  const hasExample = robots.some(isExampleRobot);
  const hasFirstCheck = fieldId === CUSTOM_FIELD_ID && isFirstCheckSession(sourceRobots);

  // Play detection for the tour (plan §3): needs hasExample, so it lives
  // here rather than with the tour hook — deps arrays evaluate eagerly.
  useEffect(() => {
    if (hasExample && playback.playing) tourMarkRef.current('play');
  }, [playback.playing, hasExample]);
  // Both side panels stay open while robots exist — there is no collapse
  // entry point left, so a panel can never be closed without a way back.
  const leftOpen = hasRobots;
  const issueCount = conflicts.length + bounds.length + obstacleHits.length;
  const rightOpen = hasRobots;
  const openImport = () => importInputRef.current?.click();
  // The repo link must open the user's system browser from the desktop shell
  // (handoff 2026-10-05): inside WKWebView/WebKitGTK a plain `target="_blank"`
  // anchor is not routed outward, so the desktop path asks the Rust shell to
  // open it (allowlisted there); the web keeps the ordinary anchor.
  const openGithub = (e: { preventDefault: () => void }) => {
    if (!IS_DESKTOP) return;
    e.preventDefault();
    void import('@tauri-apps/api/core')
      .then(({ invoke }) => invoke('open_external', { url: GITHUB_URL }))
      .catch(() => { window.open(GITHUB_URL, '_blank', 'noopener'); });
  };
  const tryExample = async () => {
    const request = ++exampleRequest.current;
    setExampleLoading(true);
    try {
      const { createWelcomeExample } = await loadWelcomeExample();
      if (request !== exampleRequest.current) return;
      const example = createWelcomeExample();
      // Show it on the field the user actually uses — first visit defaults
      // to AndyMark, afterwards the remembered season + construction.
      setScene({
        robots: withColorblindPalette(example.robots, colorblindRef.current),
        fieldId: initialFieldPref.id,
        fieldVariant: initialFieldPref.variant,
        fieldStyle: initialFieldPref.style,
        customField: undefined,
        customImageUrl: undefined,
      });
      importOriginalsRef.current.clear();
      wpilogBatchIdRef.current = null;
      hootBatchIdRef.current = null;
      hootPendingWpilogRef.current = false;
      setCheckRestoreState(null);
      setSelectedId(example.robots[0]?.trajectory.id ?? null);
      setInspectorMode('checks');
      resetCompareState();
      setView3D(false);
      setErrors([]);
      setT(0);
      setComposerOpen(false);
    } catch (err) {
      // The reload fallback replaces the whole document — no error toast for
      // it, the page re-opens the example by itself once it lands.
      if (err !== EXAMPLE_RELOADING && request === exampleRequest.current) flash(tr('welcome.exampleFailed'), 'error');
    } finally {
      if (request === exampleRequest.current) setExampleLoading(false);
    }
  };
  const startFirstCheck = () => {
    exampleRequest.current += 1;
    setExampleLoading(false);
    playback.setPlaying(false);
    const practice = withColorblindPalette(createFirstCheck(), colorblindRef.current);
    setScene({ robots: practice, alliance: 'blue', fieldId: CUSTOM_FIELD_ID,
      customField: PRACTICE_FIELD, customImageUrl: undefined, fieldStyle: 'schematic',
      drafts: {}, composerOpen: false });
    importOriginalsRef.current.clear();
    wpilogBatchIdRef.current = null;
    hootBatchIdRef.current = null;
    hootPendingWpilogRef.current = false;
    setCheckRestoreState(null);
    pathTextsRef.current.clear();
    pendingProfilesRef.current = [];
    setSelectedId(practice[0]!.trajectory.id);
    setInspectorMode('checks');
    resetCompareState();
    setView3D(false);
    setToleranceS(0);
    setErrors([]);
    setT(0);
  };
  const exitFirstCheck = () => {
    playback.setPlaying(false);
    setScene({ robots: [], fieldId: initialFieldPref.id, fieldVariant: initialFieldPref.variant,
      fieldStyle: initialFieldPref.style, customField: undefined, customImageUrl: undefined,
      drafts: {}, composerOpen: false });
    importOriginalsRef.current.clear();
    wpilogBatchIdRef.current = null;
    hootBatchIdRef.current = null;
    hootPendingWpilogRef.current = false;
    setCheckRestoreState(null);
    setSelectedId(null);
    setT(0);
    resetCompareState();
  };
  const exitExample = () => {
    // Ending the example always lands on the welcome page (user 2026-10-04:
    // keeping the session's other robots read as "exiting into another
    // workspace" whenever any non-example robot — an adopted route pick or
    // an import made while exploring — was present). Clearing the last
    // robot also clears the autosave slot, so the next launch starts at
    // the welcome page too; the whole exit stays undo-able via ⌘Z.
    setRobots([]);
    setSelectedId(null);
    playback.setPlaying(false);
    setT(0);
    setComposerOpen(false);
    importOriginalsRef.current.clear();
    wpilogBatchIdRef.current = null;
    hootBatchIdRef.current = null;
    hootPendingWpilogRef.current = false;
    setCheckRestoreState(null);
    resetCompareState();
  };
  // Landing side of the loader's reload fallback: the reloaded page re-opens
  // the example by itself, unless an autosaved session is already taking over
  // the scene (mount effects read pre-update state, so ask the source).
  useEffect(() => {
    if (!consumeExampleRetryFlag()) return;
    if (loadAutosave()?.robots.length) return;
    void tryExample();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount only
  }, []);
  // Warm the example chunk while the welcome page is on screen, so the click
  // that asks for it needs no fresh 456 KB round-trip (and survives a link
  // that drops right afterwards). Failure is logged inside the loader and
  // never pinned — a later click retries.
  useEffect(() => {
    if (hasRobots) return;
    const warm = () => void prefetchWelcomeExample().catch(() => undefined);
    if (typeof requestIdleCallback === 'function') {
      const id = requestIdleCallback(warm);
      return () => cancelIdleCallback(id);
    }
    const id = window.setTimeout(warm, 1500);
    return () => window.clearTimeout(id);
  }, [hasRobots]);
  const jumpToIssue = (time: number, robotIds: string[] = []) => {
    dismissCheckTip();
    tourMarkRef.current('issue');
    playback.setPlaying(false);
    setT(time);
    if (robotIds[0]) {
      setSelectedId(robotIds[0]);
    }
    // Checks run on the visible set only, so a located problem always
    // belongs to a robot that is already on the field.
  };

  /* ---------------------------------------------------------------- */
  /* Menu bar (2026-10-06) — one spec for the web menubar and the      */
  /* native desktop menu; ids below are the dispatch contract.         */
  /* ---------------------------------------------------------------- */

  const [exportingPackage, setExportingPackage] = useState(false);
  const exportSolutionPackage = useCallback(() => {
    if (exportingPackage) return;
    if (sessionRobots.length === 0) { flash(tr('toast.pkgNeedRobots'), 'error'); return; }
    setExportingPackage(true);
    void (async () => {
      try {
        const result = await buildSolutionPackage({
          robots: sessionRobots,
          visibleRobots: visible,
          field,
          fieldId,
          customFieldForSession: fieldId === CUSTOM_FIELD_ID ? field : undefined,
          fieldImageUrl,
          originalStore: importOriginalsRef.current,
          checkConditions,
          conflicts,
          bounds,
          obstacleHits,
          appVersion: APP_VERSION,
          secondsLabel: tr('sequence.seconds'),
          moreLabel: (count) => tr('sequence.moreActions', { n: count }),
          rtl: isRtl(lang),
          onProgress: (stage) => flash(
            tr(stage === 'recording' ? 'toast.pkgRecording' : stage === 'rendering' ? 'toast.pkgRendering' : 'toast.pkgSaving'),
            'ok',
            stage === 'recording' ? 21_000 : 2_500,
          ),
        });
        if (!result.entries.some((name) => name.startsWith('回放.'))) flash(tr('toast.pkgNoVideo'), 'error');
        const ok = await saveBytes(result.suggestedName, 'zip', result.zip);
        flash(tr(ok ? 'toast.pkgSaved' : 'toast.pkgFailed'), ok ? 'ok' : 'error');
      } catch {
        flash(tr('toast.pkgFailed'), 'error');
      } finally {
        setExportingPackage(false);
      }
    })();
  }, [exportingPackage, sessionRobots, visible, field, fieldId, fieldImageUrl, checkConditions, conflicts, bounds, obstacleHits, flash, tr, lang]);

  // Native menu undo/redo: the ⌘Z accelerator is claimed by the menu, so the
  // old keydown path never fires on desktop. Inside a text field the session
  // undo must not fire — fall through to the engine's text undo instead.
  const menuUndo = useCallback(() => {
    const el = document.activeElement instanceof Element ? document.activeElement : null;
    if (el?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]') || document.querySelector('[aria-modal="true"]')) {
      document.execCommand('undo');
      return;
    }
    undoSession();
  }, [undoSession]);
  const menuRedo = useCallback(() => {
    const el = document.activeElement instanceof Element ? document.activeElement : null;
    if (el?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"]') || document.querySelector('[aria-modal="true"]')) {
      document.execCommand('redo');
      return;
    }
    redoSession();
  }, [redoSession]);

  // Alliance, season, field construction and artwork style are view switches
  // on the same scene, so they share one rule (user request 2026-10-06): an
  // ongoing playback keeps running through them instead of pausing.
  const switchAlliance = useCallback((side: 'blue' | 'red') => {
    if (alliance === side) return;
    tourMarkRef.current('alliance');
    setScene({ alliance: side });
  }, [alliance, setScene]);
  const selectSeason = useCallback((id: string) => {
    if (id === CUSTOM_FIELD_ID) { setCfOpen(true); return; }
    setScene({ fieldId: id });
    rememberFieldPrefs(id, fieldVariant, fieldStyle);
  }, [fieldVariant, fieldStyle, setScene]);
  const selectVariant = useCallback((variant: 'welded' | 'andymark') => {
    if (fieldVariant === variant) return;
    setScene({ fieldVariant: variant });
    if (fieldId !== CUSTOM_FIELD_ID) rememberFieldPrefs(fieldId, variant, fieldStyle);
  }, [fieldVariant, fieldId, fieldStyle, setScene]);
  const selectStyle = useCallback((style: 'schematic' | 'rendered') => {
    if (fieldStyle === style) return;
    setScene({ fieldStyle: style });
    if (fieldId !== CUSTOM_FIELD_ID) rememberFieldPrefs(fieldId, fieldVariant, style);
  }, [fieldStyle, fieldId, fieldVariant, setScene]);
  const jumpFirstIssue = () => {
    const target = firstIssueTarget(conflicts, bounds, obstacleHits);
    if (target) jumpToIssue(target.time, target.robotIds);
  };

  const menuCtx = useMemo(() => ({
    t: tr,
    robotsCount: robots.length,
    hasSelection: !!selectedId && sourceRobots.some((r) => r.trajectory.id === selectedId),
    selectedVisible: selectedRobot?.visible ?? true,
    composerOpen,
    canUndo,
    canRedo,
    view3D,
    field3dAvailable,
    alliance,
    fieldId,
    fieldVariant,
    andymarkAvailable: !!field.aprilTagsAndyMark,
    hasRenderedArt: !!field.imageRendered,
    fieldStyle,
    showHeatmap,
    playing: playback.playing,
    speed: playback.speed,
    playbackRange,
    hasIssues: issueCount > 0,
    viewerOnly: VIEWER_ONLY,
    isDesktop: IS_DESKTOP,
    inAppUpdatesSupported: updateSupport?.supported,
    hasExample,
  }), [tr, robots.length, selectedId, sourceRobots, selectedRobot, composerOpen, canUndo, canRedo, view3D, field3dAvailable, alliance, fieldId, fieldVariant, field, fieldStyle, showHeatmap, playback.playing, playback.speed, playbackRange, issueCount, hasExample, updateSupport]);
  const menuSpec = useMemo(() => buildMenuSpec(menuCtx), [menuCtx]);
  const toolbarMenuItems = useMemo(() => buildToolbarMenuItems(menuCtx), [menuCtx]);

  // The full menu action table — one entry per menu-spec id. The web MenuBar
  // calls runMenuCommand directly; the desktop shell dispatches pb-menu-<id>
  // CustomEvents routed here by the effect below. The ref keeps the
  // (spec-driven) listener binding mount-stable while closures stay fresh.
  const menuHandlersRef = useRef<Record<string, () => void>>({});
  menuHandlersRef.current = {
    import: openImport,
    'import-folder': () => folderInputRef.current?.click(),
    'share-ble': () => setBleShareOpen(true),
    'open-session': () => sessionInputRef.current?.click(),
    save: saveSession,
    'export-package': exportSolutionPackage,
    'export-gif': exportGif,
    clear: clearAll,
    undo: menuUndo,
    redo: menuRedo,
    'rename-selected': () => setRenameSignal((n) => n + 1),
    'mirror-selected': () => { if (selectedId) toggleMirror(selectedId); },
    'visibility-selected': () => {
      if (!selectedId) return;
      const target = sourceRobots.find((r) => r.trajectory.id === selectedId);
      updateRobot(selectedId, { visible: !(target?.visible ?? true) });
    },
    'remove-selected': () => { if (selectedId) removeSlot(selectedId); },
    'apply-profile': () => { setCompareOpen(false); setInspectorMode('robot'); },
    'arrange-selected': () => { if (selectedId) openSequenceFor(selectedId); },
    'composer-back': () => closeComposer(),
    fit: () => resetView(),
    // The keyboard pass shares ONE 2D/3D entry with the buttons — it also
    // arms the parked-canvas flag, which the raw setters skipped.
    'view-2d': () => setViewPref(false),
    'view-3d': () => setViewPref(true),
    'alliance-blue': () => switchAlliance('blue'),
    'alliance-red': () => switchAlliance('red'),
    'construction-welded': () => selectVariant('welded'),
    'construction-andymark': () => selectVariant('andymark'),
    'style-schematic': () => selectStyle('schematic'),
    'style-rendered': () => selectStyle('rendered'),
    heatmap: () => setShowHeatmap((v) => !v),
    'play-pause': () => playback.setPlaying(!playback.playing),
    rewind: () => { playback.setPlaying(false); setT(0); },
    'step-back': () => { playback.setPlaying(false); setT((v) => v - 0.5); },
    'step-forward': () => { playback.setPlaying(false); setT((v) => v + 0.5); },
    'speed-0_25': () => playback.setSpeed(0.25),
    'speed-0_5': () => playback.setSpeed(0.5),
    'speed-1': () => playback.setSpeed(1),
    'range-full': () => setPlaybackRange('full'),
    'range-paths': () => setPlaybackRange('paths'),
    'jump-first-issue': jumpFirstIssue,
    preferences: openPreferences,
    'check-update': openPreferencesOnUpdates,
    'open-guide': () => setShowGuide(true),
    'open-shortcuts': () => setShowHelp(true),
    // Tour entry (plan §3): opens the example when none is running and
    // un-dismisses the checklist; progress survives both.
    'open-tour': () => { if (!hasExample) void tryExample(); tour.reopen(); },
    github: () => openExternalUrl(GITHUB_URL),
    about: () => { if (IS_DESKTOP) openPreferences(); else setShowPrefs(true); },
  };
  for (const f of FIELDS) {
    menuHandlersRef.current[`season-${f.id}`] = () => selectSeason(f.id);
  }
  const runMenuCommand = (id: string) => { menuHandlersRef.current[id]?.(); };

  // Desktop: bind every spec id to its pb-menu-* event (the shell evals
  // them — ADR-0003), and push the whole menu (labels included) to the
  // shell so the native menu mirrors the web one in every UI language.
  useEffect(() => {
    if (!IS_DESKTOP) return;
    const ids = menuCommandIds(menuSpec);
    const unbinds = ids.map((id) => {
      const h = () => menuHandlersRef.current[id]?.();
      window.addEventListener(`pb-menu-${id}`, h);
      return () => window.removeEventListener(`pb-menu-${id}`, h);
    });
    return () => unbinds.forEach((u) => u());
  }, [menuSpec]);
  useEffect(() => {
    if (!IS_DESKTOP) return;
    const id = setTimeout(() => {
      void import('@tauri-apps/api/core')
        .then(({ invoke }) => invoke('set_menu', { payload: menuSpecPayload(menuSpec) }))
        .catch(() => undefined);
    }, 120);
    return () => clearTimeout(id);
  }, [menuSpec]);

  // Cross-platform keyboard shortcuts for hosts without an OS-level menu bar
  // (Web, Windows desktop, Linux desktop). macOS desktop skips this so native
  // global menu accelerators never double-fire.
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (macDesktop || e.isComposing || e.altKey || (!e.metaKey && !e.ctrlKey)) return;
      if (document.querySelector('[aria-modal="true"]')) return;
      const k = e.key.toLowerCase();
      if (k === 's' && !e.shiftKey) {
        e.preventDefault();
        saveSession();
      } else if (k === 'o') {
        e.preventDefault();
        if (e.shiftKey) folderInputRef.current?.click();
        else openImport();
      } else if ((k === ',' || e.code === 'Comma') && !e.shiftKey) {
        e.preventDefault();
        openPreferences();
      } else if (k === '0' && !e.shiftKey) {
        e.preventDefault();
        if (view3D) canvas3DRef.current?.resetCam();
        else canvasRef.current?.fit();
      }
    };
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [macDesktop, saveSession, view3D]);

  return (
    <div className={`app${hasRobots ? '' : ' is-welcome'}`}>
      <header
        className="toolbar workspace-toolbar"
        data-tauri-drag-region="deep"
        aria-label={tr('app.title')}
        onPointerOver={updateWindowBackgroundDrag}
        onPointerLeave={disableWindowBackgroundDrag}
        onMouseDown={startWindowDrag}
      >
        {hasRobots && <button className="btn accent import-action" onClick={openImport}><Icon name="import" />{tr('robots.import')}</button>}
        <input ref={importInputRef} type="file" multiple hidden onChange={(e) => { if (e.target.files?.length) void importFiles(e.target.files); e.target.value = ''; }} />
        {hasRobots && <button className="btn accent import-folder-action" onClick={() => folderInputRef.current?.click()} title={tr('library.importFolderHint')}><Icon name="folder" />{tr('library.importFolder')}</button>}
        {hasRobots && !macDesktop && (
          <ToolbarMenu label={tr('menu.file')} items={toolbarMenuItems} onCommand={runMenuCommand} align="start" />
        )}
        <input
          ref={folderInputRef}
          type="file"
          multiple
          hidden
          // Directory mode must be a CONTENT attribute. WebKit reads it at
          // parse time and ignores an IDL assignment (`el.webkitdirectory =
          // true`), which silently degraded this to a plain file panel: a
          // chosen folder is not a valid file, so the change came back with
          // zero files and nothing happened. `directory` is the standardized
          // spelling; engines that know it accept either.
          // @ts-expect-error non-standard attributes, supported everywhere
          webkitdirectory=""
          directory=""
          onChange={(e) => {
            const el = e.currentTarget;
            const list = Array.from(el.files ?? []);
            // Reset before reporting, and never let the reset decide
            // whether the user hears back: some engines refuse a value
            // write on a file input.
            try {
              el.value = '';
            } catch {
              /* the picker keeps its selection; the import already ran */
            }
            void onFolderPicked(list);
          }}
        />
        <input ref={sessionInputRef} type="file" accept=".pb,.ghpb.json" hidden aria-label={tr('welcome.openSession')} onChange={(e) => {
          const file = e.currentTarget.files?.[0];
          e.currentTarget.value = '';
          if (!file) return;
          if (!isSessionFileName(file.name)) { setErrors([{ fileName: sanitizeDisplayPath(file.name), message: tr('import.notSession') }]); return; }
          void importFiles([file]);
        }} />
        {hasRobots && <span className="toolbar-divider" aria-hidden="true" />}
        {hasRobots && <button className="tool-btn square" title={tr('workspace.home')} aria-label={tr('workspace.home')} onClick={clearAll}><Icon name="home" /></button>}
        {hasRobots && <span className="toolbar-divider" aria-hidden="true" />}
        {hasRobots && <div className="history-controls">
          <button className="tool-btn square" data-session-history="undo" title={tr('workspace.undo')} aria-label={tr('workspace.undo')} disabled={!canUndo} onClick={undoSession}><Icon name="undo" /></button>
          <button className="tool-btn square" data-session-history="redo" title={tr('workspace.redo')} aria-label={tr('workspace.redo')} disabled={!canRedo} onClick={redoSession}><Icon name="redo" /></button>
        </div>}
        <span className="toolbar-spacer" data-tauri-drag-region="" />
        {hasRobots && (SHOW_PROJECT_SUPPORT ? <StarLink className="tool-btn toolbar-github" /> : <a className="tool-btn square toolbar-github" href={GITHUB_URL} target="_blank" rel="noopener noreferrer" aria-label="GitHub" title="GitHub" onClick={openGithub}><Icon name="github" size={18} /></a>)}
        {hasRobots && <span className="toolbar-divider" aria-hidden="true" />}
        {/* Save moved to the File menu (2026-10-06): the menu bar is the
            complete entry point, so the workspace keeps only controls that
            benefit from sitting next to the field. */}
        {/* The ? help entry is back (removed with 0cef73b, restored
            2026-10-10): it opens the quick guide, whose footer carries the
            keyboard-shortcuts list — the old ⋯ menu item moved in there. */}
        {!hasRobots && !macDesktop && (
          <ToolbarMenu label={tr('menu.file')} items={toolbarMenuItems} onCommand={runMenuCommand} compact align="end" />
        )}
        <button className="tool-btn square" aria-label={tr('menu.userGuide')} title={tr('menu.userGuide')} onClick={() => setShowGuide(true)}><Icon name="help" /></button>
        <button className="tool-btn square" aria-label={tr('prefs.title')} title={tr('prefs.title')} onClick={openPreferences}><Icon name="settings" /></button>
      </header>
      <div className="app-col">
        <ImportBanner errors={errors} onDismiss={() => setErrors([])} />
        <main className={`app-body workspace-body ${hasFirstCheck ? 'is-first-check' : ''} ${leftOpen ? 'with-paths' : ''} ${rightOpen ? 'with-inspector' : ''} ${compareOpen ? 'is-compare' : ''}`}>
          {leftOpen && <RobotList teamOrder={teamOrder} robots={robots} conflicts={conflicts} selectedId={selectedRobot?.trajectory.id ?? null} onSelect={selectRobot} onImport={openImport} onUpdate={updateRobot} onArrange={openSequenceFor} onSelectSettings={(id, file) => { void applySettingsFile(id, file); }} onRemoveFromMenu={removeSlot} onMirror={toggleMirror} onMirrorButtonClick={toggleMirror} mirroredIds={mirroredIds} onSetTeamAlliance={setRobotTeamAlliance} renameSignal={renameSignal} header={
            hasExample && !tour.dismissed ? <><OnboardingTasks done={tour.done} expanded={tour.expanded} onToggle={tour.toggle} onDismiss={tour.dismiss} />{Object.values(tour.done).every(Boolean) && <ProjectSupport dismissible />}</> : undefined
          } />}
          <section className="workspace-stage" aria-label={tr('canvas.view')}>
            {hasFirstCheck && <FirstCheckGuide conflict={conflicts[0]}
              clear={sourceRobots.every((r) => r.visible && !hasEmptyArrangement(r)) && conflicts.length === 0 && bounds.length === 0}
              delayed={(sourceRobots.find((r) => r.trajectory.id === PRACTICE_B_ID)?.startDelayS ?? 0) > 0}
              onPlay={() => { setT(0); playback.setPlaying(true); }}
              onLocate={(issue) => { setCompareOpen(false); setInspectorMode('checks'); jumpToIssue(issue.closestT, [issue.aId, issue.bId]); }}
              onDelay={() => { playback.setPlaying(false); setComposerOpen(false); setRobots(delayPracticeB); setT(0); }}
              onRestart={startFirstCheck} onExit={exitFirstCheck} />}
            {hasExample && <div className="example-notice"><strong>{tr('welcome.exampleBadge')}</strong><span title={tr('welcome.exampleNotice')}>{tr('welcome.exampleNotice')}</span><button className="btn small" onClick={exitExample}>{tr('welcome.exitExample')}</button></div>}
            <div className="canvas-slot">
              {/* The import page stays clean: the field picker, its construction
                  variant and the 2D/3D switch only become useful once there is
                  something on the field, so the bar appears with the robots. */}
              {hasRobots && <div className="canvas-bar workspace-canvas-bar">
                <div className="field-options">
                  <SelectControl className="field-select" aria-label={tr('workspace.season')} value={fieldId} onValueChange={selectSeason}>
                    {FIELDS.map((f) => <option key={f.id} value={f.id}>{seasonLabel(tr, f)}</option>)}
                    <option value={CUSTOM_FIELD_ID}>{tr('customField.title')}</option>
                  </SelectControl>
                  {field.aprilTagsAndyMark && <div className="seg field-variant-toggle" role="group" aria-label={tr('field.variant')}>
                    {(['welded', 'andymark'] as const).map((variant) => <button key={variant} type="button" aria-pressed={fieldVariant === variant} className={fieldVariant === variant ? 'on' : ''} onClick={() => selectVariant(variant)}>{variant === 'andymark' ? 'AndyMark' : 'Welded'}</button>)}
                  </div>}
                  {/* 2D-artwork switcher, hidden in 3D: the official field
                      model replaces the artwork plane entirely (the image
                      only feeds the no-model fallback), so both styles
                      render the same scene there (user request 2026-10-02). */}
                  {!view3D && field.imageRendered && <div className="seg field-style-toggle" role="group" aria-label={tr('field.style')}>
                    {(['schematic', 'rendered'] as const).map((style) => <button key={style} type="button" aria-pressed={fieldStyle === style} className={fieldStyle === style ? 'on' : ''} onClick={() => selectStyle(style)}>{tr(`field.style.${style}`)}</button>)}
                  </div>}
                </div>
                <div className="session-alliance" role="group" aria-label={tr('robots.alliance')}>
                  <div className="seg alliance-toggle">
                    {(['blue', 'red'] as const).map((side) => <button key={side} type="button" className={`alliance-${side}${alliance === side ? ' on' : ''}`} aria-pressed={alliance === side} onClick={() => switchAlliance(side)}>{tr(side === 'blue' ? 'robots.blue' : 'robots.red')}</button>)}
                  </div>
                </div>
                <span className="canvas-spacer" />
                {/* Overlay pair, styled after the 2D/3D switch but with each
                    side its own toggle (user request 2026-10-07): the trail
                    tape and the occupancy heatmap can be shown together,
                    separately, or not at all. It sits LEFT of the 2D/3D
                    switch on purpose — it is not part of that group. */}
                <div className="seg overlay-toggle" role="group" aria-label={tr('canvas.overlays')}>
                  <button type="button" aria-pressed={showTrail} className={showTrail ? 'on' : ''} title={tr('canvas.trailHint')} onClick={() => setShowTrail((v) => !v)}>{tr('canvas.trail')}</button>
                  <button type="button" aria-pressed={showHeatmap} className={showHeatmap ? 'on' : ''} title={tr('canvas.heatmapHint')} onClick={() => setShowHeatmap((v) => !v)}>{tr('canvas.heatmap')}</button>
                </div>
                {field3dAvailable && (
                  <div className="seg view-toggle" role="group" aria-label={tr('canvas.view')}>
                    <button aria-pressed={!view3D} className={!view3D ? 'on' : ''} aria-keyshortcuts="v" onClick={() => setViewPref(false)}>2D</button>
                    <button aria-pressed={view3D} className={view3D ? 'on' : ''} aria-keyshortcuts="v" onClick={() => setViewPref(true)}>3D</button>
                  </div>
                )}
                {/* The rest of the bar needs a robot to act on, which the gate
                    above now guarantees. */}
                <button className="tool-btn canvas-recenter" aria-label={tr('canvas.fit')} title={tr('canvas.fit')} aria-keyshortcuts="0" onClick={resetView}><Icon name="recenter" size={17} /></button>
              </div>}
              {!hasRobots ? <WelcomeScreen onImport={openImport} onImportFolder={() => folderInputRef.current?.click()} onOpenSession={() => sessionInputRef.current?.click()} onTryExample={() => void tryExample()} exampleLoading={exampleLoading} onOpenGuide={() => setShowGuide(true)} onFirstCheck={startFirstCheck} /> : <>
                {/* Parked 3D: mounted at the first 3D entry — or earlier,
                    prewarmed hidden once robots exist (see prewarm3D above) —
                    then hidden (not unmounted) while 2D shows: scene, models
                    and camera survive, so every switch is instant, first
                    click included. `active` pauses the render loop while
                    hidden; warmup() bakes one hidden frame so shaders and
                    GPU buffers are ready before the first click. Seasons
                    without an official model unmount it (field3dAvailable),
                    remounting on return to a modeled season behind the usual
                    loading fallback. */}
                {(ever3D || prewarm3D) && field3dAvailable && <div className="canvas-3d-keep" hidden={!view3D}>
                  <Suspense fallback={<div className="view-loading" role="status">{tr('workspace.loading3d')}</div>}>
                    <FieldCanvas3D active={view3D} showTrail={showTrail} showHeatmap={showHeatmap} ref={canvas3DRef} variant={fieldVariant} field={field} fieldImageUrl={fieldImageUrl} robots={previewRobots ?? visible} currentT={previewSource ? previewTime : t} dimPathIds={dimPathIds} />
                  </Suspense>
                </div>}
                {!view3D && <FieldCanvas ref={canvasRef} showTrail={showTrail} showHeatmap={showHeatmap} field={field} fieldImageUrl={fieldImageUrl} robots={previewRobots ?? visible} currentT={previewSource ? previewTime : t} conflicts={previewSource ? [] : conflicts} bounds={previewSource ? [] : bounds} obstacleHits={previewSource ? [] : obstacleHits} dimPathIds={dimPathIds} labelMemory={labelMemory2D.current} />}
              </>}
            </div>
            {hasRobots && <div className="workspace-status"><span>{tr('workspace.imported', { n: robots.length })}</span>{/* A pure indicator, not a control — no ring, no click (user 2026-10-07). */}
              <span className={`status-check${issueCount ? ' status-warning' : ''}`} role="status"><Icon name={issueCount ? 'warning' : visible.length >= 2 ? 'check' : 'path'} size={14} />{issueCount ? tr('checks.issues', { n: issueCount }) : tr(robots.length === 1 && visible.length === 1 ? 'checks.singleTitle' : visible.length < 2 ? 'checks.pairNeedsTwoTitle' : 'checks.clearTitle')}</span></div>}
          </section>
          <aside className={`workspace-inspector${compareOpen ? ' is-compare' : ''}`} hidden={!rightOpen}>
            <div className="inspector-header"><div className="seg inspector-tabs" role="group" aria-label={tr('workspace.panels')}>
              <button className={!compareOpen && inspectorMode === 'checks' ? 'on' : ''} aria-pressed={!compareOpen && inspectorMode === 'checks'} onClick={() => { setCompareOpen(false); setInspectorMode('checks'); }}>{tr('workspace.checks')}{issueCount > 0 && <span className="tab-count">{issueCount}</span>}</button>
              <button className={!compareOpen && inspectorMode === 'robot' ? 'on' : ''} aria-pressed={!compareOpen && inspectorMode === 'robot'} onClick={() => { setCompareOpen(false); setInspectorMode('robot'); }}>{tr('workspace.details')}</button>
              <button className={compareOpen ? 'on' : ''} aria-pressed={compareOpen} title={compareText(lang, 'entry.tabHint')} data-compare-tab="true" onClick={() => setCompareOpen(true)}>{compareText(lang, 'entry.tab')}</button>
            </div></div>
            {!compareOpen && inspectorMode === 'checks' && <ConflictPanel robots={robots} conflicts={conflicts} bounds={bounds} obstacleHits={obstacleHits} obstacleDefs={obstacleDefs} onJump={jumpToIssue} toleranceS={toleranceS} onToleranceChange={setToleranceS} checkRestoreState={checkRestoreState} onDismissCheckRestore={() => setCheckRestoreState(null)} guide={issueCount > 0 && showCheckTip && <UsageTip text={tr('onboarding.check')} onDismiss={dismissCheckTip} />} />}
            {!compareOpen && inspectorMode === 'robot' && <div className="inspector-scroll"><RobotInspector robot={selectedRobot ? withSeasonGeometry(selectedRobot, field.year) : undefined} libraryProfiles={selectedRobot?.profileOptions ?? []} onApplyProfile={applyProfile} /></div>}
            {compareOpen && (
              <div className="compare-inspector">
                <div className="compare-selector-bar">
                  <div className="compare-picker-grid">
                    <label className="compare-picker-field">
                      <span className="compare-picker-label">{compareText(lang, 'entry.planLabel')}</span>
                      <SelectControl
                        className="compare-select"
                        aria-label={compareText(lang, 'entry.planSelectAria')}
                        value={activeComparePlan?.key ?? ''}
                        disabled={planCandidates.length === 0}
                        onValueChange={selectComparePlan}
                      >
                        {planCandidates.length === 0
                          ? <option value="" disabled>{compareText(lang, 'entry.noPlans')}</option>
                          : planCandidates.map((candidate) => <option key={candidate.key} value={candidate.key}>{candidate.label}</option>)}
                      </SelectControl>
                    </label>
                    <label className="compare-picker-field">
                      <span className="compare-picker-label">{compareText(lang, 'entry.logLabel')}</span>
                      <SelectControl
                        className="compare-select"
                        aria-label={compareText(lang, 'entry.logSelectAria')}
                        value={activeCompareLog?.key ?? ''}
                        disabled={logCandidates.length === 0}
                        onValueChange={selectCompareLog}
                      >
                        {logCandidates.length === 0
                          ? <option value="" disabled>{compareText(lang, 'entry.noLogs')}</option>
                          : logCandidates.map((candidate) => <option key={candidate.key} value={candidate.key}>{candidate.label}</option>)}
                      </SelectControl>
                    </label>
                  </div>
                  <div className="compare-selector-actions">
                    <button
                      type="button"
                      className="btn small compare-load-log-btn"
                      title={compareText(lang, 'entry.loadLogHint')}
                      onClick={() => compareLogInputRef.current?.click()}
                    >
                      <Icon name="import" size={14} />
                      {compareText(lang, 'entry.loadLog')}
                    </button>
                    {compareLogs.length > 0 && (
                      <button
                        type="button"
                        className="btn small compare-clear-temp-btn"
                        onClick={() => {
                          setCompareLogs([]);
                          setCompareLogKey(null);
                          setCompareOffsetS(0);
                          setCompareAutoAlign(false);
                        }}
                      >
                        {compareText(lang, 'entry.clearTempLogs')}
                      </button>
                    )}
                    <input
                      ref={compareLogInputRef}
                      type="file"
                      accept=".wpilog"
                      hidden
                      data-compare-log-input="true"
                      onChange={(e) => {
                        const file = e.currentTarget.files?.[0];
                        try { e.currentTarget.value = ''; } catch { /* ignore */ }
                        if (!file) return;
                        setCompareWpilogQueue([{ file, relPath: file.name }]);
                      }}
                    />
                  </div>
                  <p className="compare-temp-note">{compareText(lang, 'entry.tempNote')}</p>
                </div>
                {compareResult && activeComparePlan && activeCompareLog ? (
                  <PlanVsLogPanel
                    result={compareResult}
                    planLabel={activeComparePlan.label}
                    logLabel={activeCompareLog.label}
                    currentPlanTimeS={t - activeComparePlan.startDelayS}
                    lengthUnit={lengthUnit}
                    lang={lang}
                    colorblind={colorblind}
                    t={compareTranslator}
                    onJump={jumpFromCompare}
                    onOffsetChange={setCompareOffsetS}
                    onAutoAlignChange={setCompareAutoAlign}
                    onClose={() => setCompareOpen(false)}
                  />
                ) : (
                  <div className="compare-empty" role="region" aria-label={compareText(lang, 'title')}>
                    <div className="compare-empty-icon"><Icon name="path" size={22} /></div>
                    <h3>{compareText(lang, 'entry.emptyTitle')}</h3>
                    <p>
                      {compareText(
                        lang,
                        planCandidates.length === 0 && logCandidates.length === 0
                          ? 'entry.needBoth'
                          : planCandidates.length === 0
                            ? 'entry.needPlan'
                            : 'entry.needLog',
                      )}
                    </p>
                    <button type="button" className="tool-btn compare-empty-close" onClick={() => setCompareOpen(false)}>
                      {compareText(lang, 'close')}
                    </button>
                  </div>
                )}
              </div>
            )}
          </aside>
        </main>
        {/* Playback spans the full workspace, below both side panels. */}
{hasRobots && !composerOpen && <footer className="app-footer"><Timeline teamOrder={teamOrder} composeAction={<button ref={composeButtonRef} className="btn small" aria-keyshortcuts="e" onClick={() => { const id = (selectedRobot ?? robots[0])?.trajectory.id; if (id) openSequenceFor(id); }}>{tr('sequence.arrange')}</button>} robots={robots} autoPeriodS={field.autoPeriodS} duration={duration} visibleDuration={visibleDuration} playback={playback} playbackRange={playbackRange} onPlaybackRangeChange={setPlaybackRange} selectedId={selectedRobot?.trajectory.id} onSelect={selectRobot} onEditTeam={openSequenceFor} onJump={jumpToIssue} guide={showPlayTip && <UsageTip text={tr('onboarding.play')} onDismiss={dismissPlayTip} />} /></footer>}
        {hasRobots && <SequenceTimelineComposer robots={sourceRobots} selectedId={selectedRobot?.trajectory.id} onSelect={selectRobot} autoPeriodS={field.autoPeriodS} startZone={field.startZone} field={field} startRegions={field.startRegions} open={composerOpen} onClose={closeComposer} onChange={editSequence} onPreviewRoute={(routeId, robotId) => { setPreviewRouteId(routeId); setPreviewRobotId(routeId ? robotId : undefined); }} onDragPreview={onComposerDragPreview} joins={sequenceJoins} playback={playback} playbackEndS={playbackEndS} playbackRange={playbackRange} onPlaybackRangeChange={setPlaybackRange} onJump={jumpToSeam} />}

      {cfOpen && <CustomFieldPanel
        open
        onClose={() => setCfOpen(false)}
        current={customField}
        currentImageUrl={customImageUrl}
        onApply={(f, url) => {
          setScene({ customField: f, customImageUrl: url, fieldId: CUSTOM_FIELD_ID });
        }}
      />}
      {toast && <div className={toast.kind === 'error' ? 'toast error' : 'toast'} role="status">{toast.msg}</div>}
      {showPrefs && <Dialog title={tr('prefs.title')} onClose={() => setShowPrefs(false)} className="preferences-dialog">
        <PreferencesPanel desktop={IS_DESKTOP} onClose={() => setShowPrefs(false)} onColorblindSaved={setColorblind} />
      </Dialog>}
      {teamAllianceQueue && (
        <TeamAllianceDialog
          teams={[...new Set(teamAllianceQueue.routes.map((route) =>
            route.relPath.includes('/') ? route.relPath.split('/')[0]! : route.id,
          ))].map((key) => ({ key, label: key }))}
          onApply={commitTeamAllianceImport}
          onCancel={() => {
            importOriginalsRef.current.releaseBatch(teamAllianceQueue.batchId);
            setTeamAllianceQueue(null);
          }}
        />
      )}
      {wpilogQueue && wpilogQueue.length > 0 && (
        <WpilogImportDialog
          files={wpilogQueue}
          field={field}
          onDone={finishWpilogImport}
          onCancel={() => {
            const store = importOriginalsRef.current;
            if (wpilogBatchIdRef.current) store.releaseBatch(wpilogBatchIdRef.current);
            if (hootBatchIdRef.current) store.releaseBatch(hootBatchIdRef.current);
            wpilogBatchIdRef.current = null;
            hootBatchIdRef.current = null;
            hootPendingWpilogRef.current = false;
            setWpilogQueue(null);
          }}
        />
      )}
      {compareWpilogQueue && compareWpilogQueue.length > 0 && (
        <WpilogImportDialog
          files={compareWpilogQueue}
          field={field}
          onDone={finishCompareWpilogImport}
          onCancel={() => setCompareWpilogQueue(null)}
        />
      )}
      {hootQueue && hootQueue.length > 0 && (
        <HootImportFlow
          files={hootQueue}
          onConverted={(converted) => finishHootImport({ converted, failures: [] })}
          onFailures={(failures) => finishHootImport({ converted: [], failures })}
          onCancel={() => {
            if (!hootPendingWpilogRef.current && hootBatchIdRef.current) {
              importOriginalsRef.current.releaseBatch(hootBatchIdRef.current);
              hootBatchIdRef.current = null;
            }
            setHootQueue(null);
          }}
        />
      )}
      {bleShareOpen && <ShareDialog onClose={() => { setBleShareOpen(false); if (IS_DESKTOP) void bleCancel().catch(() => undefined); }} onReceived={(files) => { setBleShareOpen(false); void importFiles(files.map(({ name, data }) => new File([new Uint8Array(data)], name))); }} />}
      {showGuide && <GuideDialog onClose={() => setShowGuide(false)} onOpenShortcuts={() => { setShowGuide(false); setShowHelp(true); }} onOpenUrl={openExternalUrl} />}
      {showHelp && <Dialog title={tr('help.title')} onClose={() => setShowHelp(false)} className="help-dialog">
        <header className="dialog-header">
          <h2 className="dialog-title">{tr('help.title')}</h2>
          <button type="button" className="dialog-close" aria-label={tr('ble.close')} title={tr('ble.close')} onClick={() => setShowHelp(false)}>
            <Icon name="close" size={16} />
          </button>
        </header>
        <div className="help-body">
          <p className="help-intro">{tr('help.intro')}</p>
          <div className="help-groups">
            <section>
              <h3>{tr('help.group.playback')}</h3>
              <HelpRow keys="Space" label={`${tr('timeline.play')} / ${tr('timeline.pause')}`} />
              <HelpRow keys="← / →" label={`${tr('timeline.stepBack')} / ${tr('timeline.stepForward')} · ⇧ 2 s`} />
              <HelpRow keys="Home" label={tr('timeline.rewind')} />
              <HelpRow keys="End" label={tr('help.playbackEnd')} />
              <HelpRow keys="⇧ , / ⇧ ." label={tr('timeline.playbackSpeed')} />
            </section>
            <section>
              <h3>{tr('help.group.view')}</h3>
              {/* The canvas-scope keys (zoom/orbit/pan/cube presets) went with
                  the canvas focus feature (user 2026-10-07) — scrubbing, refit
                  and the view toggle are global and stay listed. */}
              <HelpRow keys="0" label={tr('canvas.fit')} />
              <HelpRow keys="V" label={tr('help.viewToggle')} />
            </section>
            <section>
              <h3>{tr('help.group.robot')}</h3>
              <HelpRow keys=", / ." label={tr('help.switchRobot')} />
              <HelpRow keys="H" label={tr('help.hideShow')} />
              <HelpRow keys="M" label={tr('robots.mirror')} />
              <HelpRow keys="E" label={tr('sequence.arrange')} />
            </section>
            <section>
              <h3>{tr('sequence.arrange')}</h3>
              <HelpRow keys="Esc" label={tr('sequence.back')} />
              <HelpRow keys="← / →" label={`${tr('help.composerMove')} · ⇧ 1 s`} />
              <HelpRow keys="Del / ⌫" label={tr('help.deleteClip')} />
              <HelpRow keys="⇧ F10" label={tr('sequence.removeRoute')} />
            </section>
            <section>
              <h3>{tr('workspace.more')}</h3>
              <HelpRow keys="⌘Z / Ctrl+Z" label={tr('workspace.undo')} />
              <HelpRow keys="⇧⌘Z / Ctrl+⇧Z" label={tr('workspace.redo')} />
              <HelpRow keys="?" label={tr('help.title')} />
            </section>
          </div>
          <p className="help-desktop-hint">{tr('help.hint.desktop')}</p>
        </div>
      </Dialog>}
      </div>
    </div>
  );
}

function HelpRow({ keys, label }: { keys: string; label: string }) {
  return <div className="help-row"><kbd dir="ltr">{keys}</kbd><span>{label}</span></div>;
}

export function firstIssueTarget(
  conflicts: readonly CollisionInterval[],
  bounds: readonly OutOfBoundsInterval[],
  obstacleHits: readonly ObstacleCollisionInterval[],
): { time: number; robotIds: string[] } | null {
  const conflict = conflicts[0];
  if (conflict) return { time: conflict.closestT, robotIds: [conflict.aId, conflict.bId] };
  const bound = bounds[0];
  if (bound) return { time: (bound.startT + bound.endT) / 2, robotIds: [bound.robotId] };
  const obstacle = obstacleHits[0];
  if (obstacle) return { time: (obstacle.startT + obstacle.endT) / 2, robotIds: [obstacle.robotId] };
  return null;
}

export function sanitizeDisplayPath(raw: string): string {
  const cleaned = raw.replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ').trim();
  if (!cleaned) return '';
  const looksAbsolute = /^(?:file:\/\/|\/|~[\\/]|[A-Za-z]:[\\/]|\\\\)/i.test(cleaned);
  const segments = cleaned
    .replace(/^file:\/\//i, '')
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0 && seg !== '.');
  const hasTraversal = segments.includes('..');
  if (looksAbsolute || hasTraversal) {
    const base = segments.filter((seg) => seg !== '..').at(-1);
    return (base ?? cleaned).slice(0, 200);
  }
  return segments.join('/').slice(0, 200);
}

function basenameFromPath(rawPath: string): string {
  const segments = rawPath
    .replace(/^file:\/\//i, '')
    .split(/[\\/]+/)
    .filter((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
  return segments.at(-1) ?? '[local path]';
}

export function sanitizeImportErrorText(raw: string): string {
  let text = raw
    .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  // Strip local absolute paths inside quotes first (preserves spaces in directory names).
  text = text.replace(
    /(["'])(?:file:\/\/\/?|~[\\/]|\/|[A-Za-z]:[\\/]|\\\\)[^"'\r\n]*?[\\/]([^"'\\/\r\n]+)\1/gi,
    (_m, q: string, base: string) => `${q}${base}${q}`,
  );
  // File URIs (file:///...).
  text = text.replace(/\bfile:\/\/[^\s"'<>]+/gi, (m) => basenameFromPath(m));
  // Windows drive paths (drive letter + slash).
  text = text.replace(/\b[A-Za-z]:[\\/](?:[^\s"'<>\\/]+[\\/])+([^\s"'<>\\/]+)?/g, (m) => basenameFromPath(m));
  // UNC paths (\\server\share\...).
  text = text.replace(/\\\\[^\s"'<>\\]+\\[^\s"'<>\\]+(?:\\[^\s"'<>\\]+)*/g, (m) => basenameFromPath(m));
  // Home-relative paths (~/Desktop/...).
  text = text.replace(/(?<![A-Za-z0-9_.~:-])~[\\/](?:[^\s"'<>\\/]+[\\/])*([^\s"'<>\\/]+)/g, (m) => basenameFromPath(m));
  // Multi-segment POSIX absolute paths (/dir/sub/file), without touching "a / b" or "m/s".
  text = text.replace(/(?<![A-Za-z0-9_.~:-])\/(?:[^\s"'<>\/]+\/)+([^\s"'<>\/]+)?/g, (m) => basenameFromPath(m));
  if (text.length > 400) text = `${text.slice(0, 399)}…`;
  return text;
}

function parseErrorDetail(e: ParseError): string {
  const prefix = `${e.kind}: `;
  const raw = e.message.startsWith(prefix) ? e.message.slice(prefix.length) : e.message;
  const trimmed = raw.trim();
  return trimmed === e.kind ? '' : trimmed;
}

export function friendlyParseError(
  e: ParseError,
  fileName: string,
  tr: ReturnType<typeof useI18n>['t'],
  detectedFormat: DetectedFormat = 'unknown',
): string {
  const safeFile = sanitizeDisplayPath(fileName);
  switch (e.kind) {
    case 'invalid-json':
      return tr('import.invalidJson');
    case 'missing-trajectory':
      return tr('import.missingTrajectory');
    case 'empty-trajectory':
      return tr('import.empty');
    case 'not-yet-supported': {
      const detail = parseErrorDetail(e);
      return sanitizeImportErrorText(detail || e.message);
    }
    case 'unrecognized-format': {
      const detail = parseErrorDetail(e);
      // Use Core's structural format detection rather than parsing English prose:
      // a recognized format (e.g. PathPlanner .auto missing a referenced .path,
      // bad waitTime, or Choreo sample validation error) surfaces its specific
      // detail; truly unknown files keep the localized supported-formats hint.
      if (detectedFormat !== 'unknown' && detail) {
        return sanitizeImportErrorText(detail);
      }
      return tr('import.unrecognized', { f: safeFile });
    }
    default: {
      const detail = parseErrorDetail(e);
      return detail
        ? sanitizeImportErrorText(detail)
        : tr('import.unrecognized', { f: safeFile });
    }
  }
}
