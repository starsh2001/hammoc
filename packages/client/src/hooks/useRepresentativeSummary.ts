/**
 * useRepresentativeSummary — the representative row's live summary (Story 60.5).
 *
 * The first value comes from its own request (the row renders after the project
 * list loads, so it can miss the room's first broadcast), and again on every
 * reconnect; later values come from `representative:summary` on the `dashboard`
 * room the project list already subscribes to. Every request and every
 * broadcast takes a turn number, and a response lands only if nothing newer
 * arrived since it was asked — a late response never overwrites a fresher
 * broadcast. Component state only, no global store (60.4 SM 결정 6).
 */

import { useEffect, useState } from 'react';
import type { RepresentativeSummary } from '@hammoc/shared';
import { getSocket } from '../services/socket';
import { representativeApi } from '../services/api/representative';

export function useRepresentativeSummary(): RepresentativeSummary | undefined {
  const [summary, setSummary] = useState<RepresentativeSummary>();

  useEffect(() => {
    const socket = getSocket();
    let disposed = false;
    let turn = 0;

    const fetchSummary = () => {
      const mine = ++turn;
      representativeApi
        .summary()
        .then((value) => {
          if (!disposed && mine === turn) setSummary(value);
        })
        .catch(() => {
          // Display only — the row keeps its last value (or the plain open label).
        });
    };
    const onSummary = (value: RepresentativeSummary) => {
      turn++;
      setSummary(value);
    };

    socket.on('representative:summary', onSummary);
    socket.on('connect', fetchSummary);
    fetchSummary();

    return () => {
      disposed = true;
      socket.off('representative:summary', onSummary);
      socket.off('connect', fetchSummary);
    };
  }, []);

  return summary;
}
