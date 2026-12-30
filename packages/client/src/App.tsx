/**
 * App Component
 * Story 2.2: Login Page with Authentication
 * Story 2.3: Session Cookie Management
 * Story 2.6: Onboarding Screen
 * Story 3.2: Project List UI
 * Story 3.4: Session List UI
 * Story 3.5: Session History Loading
 * Story 4.7: Connection Status Display - Added toast notifications
 * Story 11.3: TextEditor global mount
 *
 * Main application entry point with routing and auth guard
 */

import { useEffect, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import { ProjectTabLayout } from './layouts/ProjectTabLayout';
import { AuthGuard } from './components/AuthGuard';
import { PublicRoute } from './components/PublicRoute';
import { useTheme } from './hooks/useTheme';
import { usePreferencesStore } from './stores/preferencesStore';
import { useAccountStore } from './stores/accountStore';
import { useAuthStore } from './stores/authStore';
import { useProjectStore } from './stores/projectStore';
import { useTerminalStore } from './stores/terminalStore';
import { useDiskSpaceStore } from './stores/diskSpaceStore';
import { useSafeRestartStore } from './stores/safeRestartStore';
import { TextEditor } from './components/editor/TextEditor';
import { ExpandedTextEditor } from './components/editor/ExpandedTextEditor';
import { ImageViewer } from './components/viewer/ImageViewer';
import { LazyViewers } from './components/viewer/LazyViewers';
import { SecurityOverrideDialog } from './components/SecurityOverrideDialog';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useAppResumeRecovery } from './hooks/useAppResumeRecovery';
import { useScreenPresence } from './hooks/useScreenPresence';
import { useHamiAlerts } from './hooks/useHamiAlerts';
import { usePanelStore } from './stores/panelStore';
import { resolveAssistantEnabled } from '@hammoc/shared';
import { useProjectRelocationRedirect } from './hooks/useProjectRelocationRedirect';
import { useProjectDeletedRedirect } from './hooks/useProjectDeletedRedirect';
import { useFolderRevealRouting } from './hooks/useFolderRevealRouting';
import { LoadingSpinner } from './components/LoadingSpinner';
import { AppUpdateBanner } from './components/AppUpdateBanner';
import { lazyChunk } from './utils/chunkReload';
import { debugLogger } from './utils/debugLogger';
import { setSocketConnectionAllowed } from './services/socket';

// Every page is its own chunk, fetched when its route is entered — a cold load of the chat
// page no longer parses the settings, board, terminal or git screens. The app shell (guards,
// the project tab layout, the global overlays) stays in the entry chunk.
const LoginPage = lazyChunk('page:login', () => import('./pages/LoginPage').then((m) => ({ default: m.LoginPage })));
const OnboardingWizardPage = lazyChunk('page:onboarding', () =>
  import('./pages/OnboardingWizardPage').then((m) => ({ default: m.OnboardingWizardPage })),
);
const ProjectListPage = lazyChunk('page:project-list', () =>
  import('./pages/ProjectListPage').then((m) => ({ default: m.ProjectListPage })),
);
const MethodologyOverview = lazyChunk('page:methodology-overview', () =>
  import('./pages/MethodologyOverview').then((m) => ({ default: m.MethodologyOverview })),
);
const FileExplorerTab = lazyChunk('page:files', () =>
  import('./components/files/FileExplorerTab.js').then((m) => ({ default: m.FileExplorerTab })),
);
const ProjectSessionsPage = lazyChunk('page:sessions', () =>
  import('./pages/ProjectSessionsPage').then((m) => ({ default: m.ProjectSessionsPage })),
);
const ProjectRunnerPage = lazyChunk('page:runner', () =>
  import('./pages/ProjectRunnerPage').then((m) => ({ default: m.ProjectRunnerPage })),
);
const ProjectRunnerInstancePage = lazyChunk('page:runner-instance', () =>
  import('./pages/ProjectRunnerInstancePage').then((m) => ({ default: m.ProjectRunnerInstancePage })),
);
const ProjectGitPage = lazyChunk('page:git', () => import('./pages/ProjectGitPage').then((m) => ({ default: m.ProjectGitPage })));
const ProjectTerminalPage = lazyChunk('page:terminal', () =>
  import('./pages/ProjectTerminalPage').then((m) => ({ default: m.ProjectTerminalPage })),
);
const ProjectBoardPage = lazyChunk('page:board', () =>
  import('./pages/ProjectBoardPage').then((m) => ({ default: m.ProjectBoardPage })),
);
const ProjectSettingsPage = lazyChunk('page:project-settings', () =>
  import('./pages/ProjectSettingsPage').then((m) => ({ default: m.ProjectSettingsPage })),
);
// Story 63.3: the residence's news pages (other projects are sent to their overview).
// 2026-12-23: the decisions and unread pages became one notifications page.
const HamiNotificationsPage = lazyChunk('page:hami-notifications', () =>
  import('./pages/HamiPages').then((m) => ({ default: m.HamiNotificationsPage })),
);
// 2026-10-21: every project's runs, beside the news pages.
const HamiRunsPage = lazyChunk('page:hami-runs', () =>
  import('./pages/HamiPages').then((m) => ({ default: m.HamiRunsPage })),
);
// Story 63.5: the Hami window carries the quick panel frame — fetched with the first screen that shows it.
const HamiWindowHost = lazyChunk('overlay:hami-window', () =>
  import('./components/representative/HamiWindowHost').then((m) => ({ default: m.HamiWindowHost })),
);
const ChatPage = lazyChunk('page:chat', () => import('./pages/ChatPage').then((m) => ({ default: m.ChatPage })));
const SettingsPage = lazyChunk('page:settings', () => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));

function AppContent() {
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  // Both endpoints are session-protected. First-run edits remain local until
  // setup/login creates the cookie; logging out stops their background work.
  useEffect(() => {
    const preferences = usePreferencesStore.getState();
    preferences.setAuthenticated(isAuthenticated);
    debugLogger.setAuthenticated(isAuthenticated);
    if (isAuthenticated) void preferences.init();
  }, [isAuthenticated]);

  // The socket connects only on a signed-in session: the server refuses any other, and
  // a login or onboarding screen that connected only left the refused connection's
  // teardown race in the console (RU-03.1 v2 verify6 new-A). Login, setup and a status
  // check that finds the session all land here; a logout or a 401 drops the connection.
  useEffect(() => {
    setSocketConnectionAllowed(isAuthenticated);
  }, [isAuthenticated]);

  // Account-lifecycle + usage sync must outlive any page: a logout broadcast landing while the
  // user sits on a board/git/terminal route has no page-level listener, and nothing can correct
  // the stale usage afterwards (no credential → no further broadcasts). Also carries the 2-min
  // usage poll into pages other than chat (the settings page promises "resumes automatically"
  // during a throttle window, which needs this). Mounted ONCE here — page components must not
  // subscribe again (duplicate handlers would double-fetch on every event).
  useEffect(() => useAccountStore.getState().subscribe(), []);

  // The active account's subscription tier decides whether plan-gated models (Fable 5)
  // bill to the plan or to usage credits — Max/Team Premium include them, Pro/Team
  // Standard pay with credits. The model pickers live outside the settings page (which
  // used to be the only place that loaded any account data), so pull the cached account
  // info here. Info, not the stored-account list: the list only holds accounts captured
  // by a login performed inside Hammoc, so a terminal `claude login` leaves it empty —
  // and an unknown tier fails closed, which would hide Fable 5 on a Max plan.
  //
  // Keyed on `isAuthenticated`, NOT mount: /api/account is session-guarded, so a first-run
  // or logged-out load fetches it before the session exists, gets a 401, and — with a
  // mount-only effect — never retries. The tier then stayed unknown for the whole session
  // and the picker hid Fable 5 on a Max plan until a manual reload (caught end-to-end in
  // the Docker verification run, invisible to unit tests that start out authenticated).
  useEffect(() => {
    if (!isAuthenticated) return;
    void useAccountStore.getState().fetchInfo();
  }, [isAuthenticated]);

  // Multi-device methodology sync (Epic 43): a transition/install on another
  // browser broadcasts project:settings-changed — the store patch keeps card
  // badges and overview routing truthful even when no settings panel is
  // mounted. Same mount-once rule as the account subscription above.
  useEffect(() => useProjectStore.getState().subscribeSettingsSync(), []);

  // Story BS-35: project relocation events reach every browser — the list refreshes, the
  // initiator gets its toast, and a screen showing the moved project follows it to its
  // new address (same sub-path, new slug). Keyed on login (RU-09.2.1 v2 #15): the
  // subscription starts with a session-guarded read, which a login or onboarding screen
  // would only send to fail with a 401 — and the events themselves reach only a socket on
  // a signed-in session. The store keeps this tab's position across the re-subscription, so
  // a tab that was signed in replays on sign-in what finished while it was signed out — a
  // move started here settles (RU-09.2.1 v2 verify5 new-A); a tab that never read one only
  // takes the baseline (SR-D v2 verify2 new-1).
  useEffect(() => {
    if (!isAuthenticated) return;
    return useProjectStore.getState().subscribeRelocationEvents();
  }, [isAuthenticated]);
  useProjectRelocationRedirect();
  // RU-09.1.1 v2 #29: a screen under a project deleted elsewhere goes back to the list.
  useProjectDeletedRedirect();
  // Story BS-48: a folder link opens the file explorer that can show it.
  useFolderRevealRouting();

  // Terminal availability decides whether the project tab row and the quick panel show a
  // terminal tab, so it is heard app-wide — not only while a terminal screen is mounted
  // (RU-12.2 v2 verify16 #33). Only on a signed-in socket, like the feeds around it.
  useEffect(() => {
    if (!isAuthenticated) return;
    return useTerminalStore.getState().subscribeTerminalAccess();
  }, [isAuthenticated]);

  // The disk-space banner (home, project tabs, chat) reads one app-wide feed, so
  // moving between screens neither refetches nor misses an event. Session-guarded
  // endpoint — keyed on login like the account info above.
  useEffect(() => {
    if (!isAuthenticated) return;
    return useDiskSpaceStore.getState().subscribe();
  }, [isAuthenticated]);

  // Story BS-53: the safe-restart banner's feed — app-wide for the same reason, and so every
  // tab reloads into the new build once the restart is through.
  useEffect(() => {
    if (!isAuthenticated) return;
    return useSafeRestartStore.getState().subscribe();
  }, [isAuthenticated]);

  // Recover socket + auth state when browser resumes from background
  useAppResumeRecovery();

  // Story 63.1: report which conversation this screen shows and whether a person
  // is at it — the server's unread marks and conversation notifications follow it.
  useScreenPresence(isAuthenticated);

  // Story 63.5: Hami's window on screens without a quick panel, and its news bubbles /
  // small alerts — only while signed in with the assistant on.
  const hamiOn = usePreferencesStore((s) => isAuthenticated && s.loaded && resolveAssistantEnabled(s.preferences));
  useHamiAlerts(hamiOn);
  // An open Hami window closes with the assistant (it must not come back on its own).
  useEffect(() => {
    if (!hamiOn) usePanelStore.getState().closeHamiWindow();
  }, [hamiOn]);

  // Initialize theme on app mount (useTheme handles DOM class updates internally)
  useTheme();

  return (
    // Top-level routes wait on a full-screen spinner; routes inside the project tab layout
    // suspend inside its content area instead (see ProjectTabLayout), so the tab bar stays.
    <Suspense
      fallback={
        <div className="min-h-screen flex items-center justify-center bg-gray-100 dark:bg-surface-page">
          <LoadingSpinner size="lg" />
        </div>
      }
    >
      <Routes>
        <Route path="/login" element={<PublicRoute><LoginPage /></PublicRoute>} />
        <Route path="/onboarding" element={<OnboardingWizardPage />} />
        <Route
          path="/"
          element={
            <AuthGuard>
              <ProjectListPage />
            </AuthGuard>
          }
        />
        <Route
          path="/project/:projectSlug"
          element={
            <AuthGuard>
              <ProjectTabLayout />
            </AuthGuard>
          }
        >
          <Route index element={<MethodologyOverview />} />
          <Route path="files" element={<FileExplorerTab />} />
          <Route path="sessions" element={<ProjectSessionsPage />} />
          <Route path="runner" element={<ProjectRunnerPage />} />
          <Route path="runner/:instanceId" element={<ProjectRunnerInstancePage />} />
          <Route path="git" element={<ProjectGitPage />} />
          <Route path="terminal" element={<ProjectTerminalPage />} />
          <Route path="board" element={<ProjectBoardPage />} />
          <Route path="settings" element={<ProjectSettingsPage />} />
          <Route path="notifications" element={<HamiNotificationsPage />} />
          {/* The two pages it replaced — an old link or bookmark lands on the notifications. */}
          <Route path="decisions" element={<Navigate to="../notifications" relative="path" replace />} />
          <Route path="unread" element={<Navigate to="../notifications" relative="path" replace />} />
          <Route path="runs" element={<HamiRunsPage />} />
        </Route>
        <Route
          path="/settings"
          element={
            <AuthGuard>
              <SettingsPage />
            </AuthGuard>
          }
        />
        <Route
          path="/settings/:tab"
          element={
            <AuthGuard>
              <SettingsPage />
            </AuthGuard>
          }
        />
        <Route
          path="/settings/:tab/:sub"
          element={
            <AuthGuard>
              <SettingsPage />
            </AuthGuard>
          }
        />
        <Route
          path="/project/:projectSlug/session/:sessionId"
          element={
            <AuthGuard>
              <ChatPage />
            </AuthGuard>
          }
        />
        <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
      {hamiOn && <HamiWindowHost />}
    </Suspense>
  );
}

// sonner defaults to its own light theme and does not read the .dark class: hand it the
// app's resolved mode (never "system", which sonner resolves from the OS, not the app).
// Its own component so a theme change re-renders only the toaster.
function ThemedToaster() {
  const { resolvedTheme } = useTheme();
  return <Toaster position="top-right" richColors duration={3000} theme={resolvedTheme} />;
}

function App() {
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <ThemedToaster />
        <TextEditor />
        <ExpandedTextEditor />
        <ImageViewer />
        <LazyViewers />
        <SecurityOverrideDialog />
        <AppContent />
        <AppUpdateBanner />
      </BrowserRouter>
    </ErrorBoundary>
  );
}

export default App;
