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

import { useEffect, lazy, Suspense } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import { LoginPage } from './pages/LoginPage';
import { OnboardingWizardPage } from './pages/OnboardingWizardPage';
import { ProjectListPage } from './pages/ProjectListPage';
import { BmadOverview } from './pages/BmadOverview';
import { ProjectSessionsPage } from './pages/ProjectSessionsPage';
import { ProjectQueuePage } from './pages/ProjectBatchPage';
import { ProjectGitPage } from './pages/ProjectGitPage';
import { ProjectTerminalPage } from './pages/ProjectTerminalPage';
import { ProjectBoardPage } from './pages/ProjectBoardPage';
import { ProjectSettingsPage } from './pages/ProjectSettingsPage';
import { ChatPage } from './pages/ChatPage';
import { SettingsPage } from './pages/SettingsPage';
import { ProjectTabLayout } from './layouts/ProjectTabLayout';
import { AuthGuard } from './components/AuthGuard';
import { PublicRoute } from './components/PublicRoute';
import { useTheme } from './hooks/useTheme';
import { usePreferencesStore } from './stores/preferencesStore';
import { useAccountStore } from './stores/accountStore';
import { TextEditor } from './components/editor/TextEditor';
import { ExpandedTextEditor } from './components/editor/ExpandedTextEditor';
import { ImageViewer } from './components/viewer/ImageViewer';
import { usePdfViewerStore } from './stores/pdfViewerStore';
import { useMermaidViewerStore } from './stores/mermaidViewerStore';
import { FileExplorerTab } from './components/files/FileExplorerTab.js';
import { ErrorBoundary } from './components/ErrorBoundary';
import { useAppResumeRecovery } from './hooks/useAppResumeRecovery';

// The PDF viewer pulls in pdf.js (~hundreds of KB), so lazy-load it — the chunk
// is only fetched when a PDF is actually opened.
const PdfViewer = lazy(() =>
  import('./components/viewer/PdfViewer').then((m) => ({ default: m.PdfViewer })),
);

// mermaid pulls in d3 (~hundreds of KB), so lazy-load it too — the chunk is
// only fetched when a diagram is actually opened.
const MermaidViewer = lazy(() =>
  import('./components/viewer/MermaidViewer').then((m) => ({ default: m.MermaidViewer })),
);

function AppContent() {
  // Initialize server-side preferences (fetches from server, migrates localStorage if needed)
  useEffect(() => {
    usePreferencesStore.getState().init();
  }, []);

  // Account-lifecycle + usage sync must outlive any page: a logout broadcast landing while the
  // user sits on a board/git/terminal route has no page-level listener, and nothing can correct
  // the stale usage afterwards (no credential → no further broadcasts). Also carries the 2-min
  // usage poll into pages other than chat (the settings page promises "resumes automatically"
  // during a throttle window, which needs this). Mounted ONCE here — page components must not
  // subscribe again (duplicate handlers would double-fetch on every event).
  useEffect(() => useAccountStore.getState().subscribe(), []);

  // Recover socket + auth state when browser resumes from background
  useAppResumeRecovery();

  // Initialize theme on app mount (useTheme handles DOM class updates internally)
  useTheme();

  return (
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
        <Route index element={<BmadOverview />} />
        <Route path="files" element={<FileExplorerTab />} />
        <Route path="sessions" element={<ProjectSessionsPage />} />
        <Route path="queue" element={<ProjectQueuePage />} />
        <Route path="git" element={<ProjectGitPage />} />
        <Route path="terminal" element={<ProjectTerminalPage />} />
        <Route path="board" element={<ProjectBoardPage />} />
        <Route path="settings" element={<ProjectSettingsPage />} />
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
        path="/project/:projectSlug/session/:sessionId"
        element={
          <AuthGuard>
            <ChatPage />
          </AuthGuard>
        }
      />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
  );
}

function App() {
  const openPdf = usePdfViewerStore((s) => s.openPdf);
  const openMermaid = useMermaidViewerStore((s) => s.openMermaid);
  return (
    <ErrorBoundary>
      <BrowserRouter>
        <Toaster position="top-right" richColors duration={3000} />
        <TextEditor />
        <ExpandedTextEditor />
        <ImageViewer />
        {openPdf && (
          <Suspense fallback={null}>
            <PdfViewer />
          </Suspense>
        )}
        {openMermaid && (
          <Suspense fallback={null}>
            <MermaidViewer />
          </Suspense>
        )}
        <AppContent />
      </BrowserRouter>
    </ErrorBoundary>
  );
}

export default App;
