/**
 * SplashLogo - Hammoc splash mark for the pre-app screens (login, server unreachable).
 *
 * logo-splash.png has a white glow baked in for dark backgrounds, so it sits on a
 * tile of the header token (dark in every preset, light or dark theme) — the same
 * backdrop BrandLogo gets inside the app. On a light page the glow would otherwise
 * smear into a grey halo around the wordmark (RU-06.2 v2 #21).
 */

export function SplashLogo() {
  return (
    <div
      data-testid="splash-logo"
      className="mx-auto mb-2 w-fit rounded-2xl bg-surface-header dark:bg-surface-chrome p-3"
    >
      <img src="/logo-splash.png" alt="Hammoc" className="w-40 h-auto" />
    </div>
  );
}
