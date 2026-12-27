/**
 * Derived, rebuildable learning projection for live gateway memory.
 *
 * Applies the SAME deterministic `applyLearningEvent` used by offline replay
 * to the durable ledger events, so the posterior and ecological projections
 * reflect real gateway outcomes (transport outcome, usability, deterministic
 * verification) without changing production selection.
 *
 * It is a projection, not the source of truth: discard it and call `rebuild()`
 * from the durable event log at any time.
 */

import { PosteriorStore } from '../decision/posteriorStore';
import { EcologicalMemory } from '../ecology/ecologicalMemory';
import { applyLearningEvent, type ApplyResult } from './posteriorUpdater';
import { sortForReplay } from './replayEngine';
import type { LearningEvent } from './eventLedger';

export interface LearningProjectionStats {
  eventsSeen: number;
  applied: number;
  skipped: number;
  duplicates: number;
}

export class LearningProjection {
  readonly store = new PosteriorStore();
  readonly ecology = new EcologicalMemory();
  private seen = new Set<string>();
  private statsState: LearningProjectionStats = {
    eventsSeen: 0,
    applied: 0,
    skipped: 0,
    duplicates: 0,
  };

  /** Rebuild from the full durable event log (deterministic; resets state). */
  rebuild(events: LearningEvent[]): LearningProjectionStats {
    this.seen = new Set<string>();
    this.statsState = { eventsSeen: 0, applied: 0, skipped: 0, duplicates: 0 };
    for (const e of sortForReplay(events)) {
      this.applyInternal(e, Date.parse(e.timestamp) || 0);
    }
    return this.stats();
  }

  /** Apply one newly recorded event; duplicates are ignored by eventId. */
  apply(event: LearningEvent, nowMs?: number): ApplyResult {
    return this.applyInternal(
      event,
      nowMs ?? (Date.parse(event.timestamp) || Date.now())
    );
  }

  private applyInternal(event: LearningEvent, nowMs: number): ApplyResult {
    this.statsState.eventsSeen++;
    const result = applyLearningEvent(
      event,
      { store: this.store, ecology: this.ecology },
      this.seen,
      nowMs
    );
    if (result.status === 'applied') this.statsState.applied++;
    else if (result.status === 'duplicate') this.statsState.duplicates++;
    else this.statsState.skipped++;
    return result;
  }

  stats(): LearningProjectionStats {
    return { ...this.statsState };
  }

  exportState(): ReturnType<PosteriorStore['exportState']> {
    return this.store.exportState();
  }
}
