/**
 * Story BS-49: is the security-override switch on? Every server step that opens something a
 * security block would refuse — a network share grant, an HTML preview let out of its
 * isolation, an external image relayed — asks here first, so the screen's warning dialog
 * alone never opens anything. Read from the saved preferences on each call. On unless the
 * person turned it off (owner 2026-12-23: block by default, let the warning open it); an
 * unreadable preferences file counts as off.
 */

import { preferencesService } from './preferencesService.js';

export async function isSecurityOverrideOn(): Promise<boolean> {
  try {
    return (await preferencesService.readPreferences()).securityOverrideEnabled !== false;
  } catch {
    return false;
  }
}
