/**
 * Deterministic replay: rebuild posterior / ecological state from the ledger.
 *
 * Events are ordered by (timestamp, eventId) so replay does not depend on
 * append order or on Map iteration order. Replaying the same ledger twice must
 * produce byte-identical exported state.
 */

import type { LearningEvent } from './eventLedger';
import { PosteriorStore } from '../decision/posteriorStore';
import { EcologicalMemory } from '../ecology/ecologicalMemory';
import { applyLearningEvent, type LearningTargets } from './posteriorUpdater';

export interface ReplayOptions {
  ecology?: EcologicalMemory;
  /** Cap for out-of-order timestamps; defaults to the event's own timestamp. */
  nowMsFor?: (e: LearningEvent) => number;
}

export interface ReplayResult {
  applied: number;
  duplicates: number;
  skipped: number;
  store: PosteriorStore;
  ecology?: EcologicalMemory;
}

export function sortForReplay(events: LearningEvent[]): LearningEvent[] {
  return [...events].sort((a, b) => {
    const ta = Date.parse(a.timestamp) || 0;
    const tb = Date.parse(b.timestamp) || 0;
    if (ta !== tb) return ta - tb;
    return a.eventId < b.eventId ? -1 : a.eventId > b.eventId ? 1 : 0;
  });
}

export function replay(events: LearningEvent[], opts: ReplayOptions = {}): ReplayResult {
  const store = new PosteriorStore();
  const ecology = opts.ecology;
  const targets: LearningTargets = { store, ecology };
  const seen = new Set<string>();
  let applied = 0;
  let duplicates = 0;
  let skipped = 0;
  for (const e of sortForReplay(events)) {
    const nowMs = opts.nowMsFor ? opts.nowMsFor(e) : Date.parse(e.timestamp) || 0;
    const r = applyLearningEvent(e, targets, seen, nowMs);
    if (r.status === 'applied') applied++;
    else if (r.status === 'duplicate') duplicates++;
    else skipped++;
  }
  return { applied, duplicates, skipped, store, ecology };
}
