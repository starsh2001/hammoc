/**
 * Disk-space status (2026-10-11) — the volumes below the warning threshold and
 * the effective thresholds. GET /system/disk-space; changes also arrive as the
 * `disk:space-change` socket push.
 */

import { api } from './client.js';
import type { DiskSpaceStatus } from '@hammoc/shared';

export const diskSpaceApi = {
  getStatus: () => api.get<DiskSpaceStatus>('/system/disk-space'),
};
