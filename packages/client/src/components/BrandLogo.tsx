/**
 * BrandLogo - Brand mark using logo images
 * Desktop: logo-header.png (horizontal), Mobile: logo-splash.png (vertical/icon)
 *
 * Clickable: navigates to project list (/) from any page.
 * On Hami's screens the mark is Hami's own (`hami` — the Hami avatar tile) and
 * leads to Hami's conversation list instead (owner request 2026-10-22).
 */

import { useNavigate, useParams } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { HamiAvatar } from './representative/HamiAvatar';
import { useRepresentativeName } from '../hooks/useRepresentativeName';

interface BrandLogoProps {
  /** Image height in pixels (default: 40) */
  size?: number;
  /** Show Hami's mark instead of Hammoc's. */
  hami?: boolean;
  /**
   * Pick the wide or narrow mark by the nearest `@container` ancestor's width instead of
   * the viewport's — for a header that a sidebar quick panel can narrow below the viewport
   * (the chat header, RU-03.2.1 v2 verify25 #31). Same 768px edge.
   */
  fitContainer?: boolean;
}

export function BrandLogo({ size = 40, hami = false, fitContainer = false }: BrandLogoProps) {
  const navigate = useNavigate();
  const { t } = useTranslation('common');
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const name = useRepresentativeName();
  const toHamiList = hami && !!projectSlug;

  return (
    <button
      type="button"
      onClick={() => navigate(toHamiList ? `/project/${projectSlug}/sessions` : '/')}
      aria-label={toHamiList ? t('hami.tab.openScreen', { name }) : t('layout.goToProjectList')}
      data-testid="brand-logo"
      className="flex items-center self-center rounded-lg transition-opacity hover:opacity-80 focus:outline-none focus:ring-2 focus:ring-blue-400"
    >
      {hami ? <HamiAvatar size="lg" /> : <>
      {/* Wide: horizontal logo */}
      <img
        src="/logo-header.png"
        alt="Hammoc"
        className={`select-none hidden ${fitContainer ? '@3xl:block!' : 'md:block!'}`}
        style={{ height: `${size}px`, width: 'auto' }}
        draggable={false}
      />
      {/* Narrow: splash/icon logo */}
      <img
        src="/logo-splash.png"
        alt="Hammoc"
        className={`select-none ${fitContainer ? '@3xl:hidden' : 'md:hidden'}`}
        style={{ height: `${size}px`, width: 'auto' }}
        draggable={false}
      />
      </>}
    </button>
  );
}
