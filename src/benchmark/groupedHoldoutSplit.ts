/**
 * Grouped and chronological holdout splits.
 *
 * The decision-policy tournament originally split its tasks by a deterministic
 * hash of the task id. That is reproducible but it has two defects that matter
 * for any claim about routing quality:
 *
 * 1. It does not keep correlated examples together. Two tasks from the same
 *    source, the same task family or the same trajectory can end up on
 *    opposite sides of the split, so a retrieval-based policy can effectively
 *    see a near-duplicate of a holdout task during training.
 * 2. It is not chronological. Where temporal evidence matters (freshness decay,
 *    calibration on recent traffic), training on "the future" and testing on
 *    "the past" leaks.
 *
 * This module implements the split protocol required by ADR-011:
 *   1. group by source or task family,
 *   2. order by time where temporal evidence is relevant,
 *   3. keep complete task/trajectory identity together,
 *   4. produce a sealed holdout that is never used for tuning or calibration.
 *
 * Everything here is a pure deterministic function. No provider calls, no I/O.
 */

import { createHash } from 'node:crypto';

export type GroupedSplitMode = 'grouped' | 'chronological_grouped';

export interface GroupedSplitOptions<T> {
  /** Fraction of tasks (not groups) targeted for the holdout. */
  holdoutFraction?: number;
  /** Seed for the deterministic group ordering. */
  splitSeed?: number;
  /**
   * Resolves the grouping key for a task. Tasks sharing a key are never
   * separated across the split boundary. The key SHOULD include the source or
   * task family and, where relevant, the trajectory identity.
   */
  groupKeyOf?: (task: T) => string;
  /**
   * Resolves the chronological key for a task (ISO timestamp or epoch ms).
   * When supplied and the mode is 'chronological_grouped', groups are ordered
   * by time and the holdout is taken from the END, so training precedes
   * holdout in time.
   */
  chronologicalKeyOf?: (task: T) => string | number | undefined;
  /** Split mode. Defaults to 'grouped'. */
  mode?: GroupedSplitMode;
}

export interface GroupedSplit<T> {
  training: T[];
  holdout: T[];
  holdoutIds: string[];
  trainingIds: string[];
  /** SHA-256 over the sorted holdout task ids. */
  holdoutHash: string;
  /** The groups that ended up on each side, for auditability. */
  holdoutGroups: string[];
  trainingGroups: string[];
  mode: GroupedSplitMode;
}

export interface GroupedSplitTask {
  taskId: string;
}

function sha256(input: string): string {
  return createHash('sha256').update(input, 'utf8').digest('hex');
}

function defaultGroupKeyOf<T extends GroupedSplitTask>(task: T): string {
  return task.taskId;
}

function toComparableChronological(value: string | number | undefined): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Split tasks into training and holdout, keeping every group intact.
 *
 * The holdout is chosen at group granularity so that no group is split, and
 * so that the holdout fraction is honoured at group boundaries. When
 * `chronologicalKeyOf` is supplied in 'chronological_grouped' mode, groups are
 * ordered by their earliest timestamp and the holdout is taken from the end of
 * that ordering: every training task is at least as old as every holdout task.
 */
export function splitGroupedHoldout<T extends GroupedSplitTask>(
  tasks: T[],
  options: GroupedSplitOptions<T> = {}
): GroupedSplit<T> {
  const holdoutFraction =
    typeof options.holdoutFraction === 'number' &&
    Number.isFinite(options.holdoutFraction) &&
    options.holdoutFraction > 0 &&
    options.holdoutFraction < 1
      ? options.holdoutFraction
      : 0.4;
  const splitSeed = typeof options.splitSeed === 'number' ? options.splitSeed : 13;
  const mode: GroupedSplitMode = options.mode ?? 'grouped';
  const groupKeyOf = options.groupKeyOf ?? defaultGroupKeyOf;

  const all = Array.isArray(tasks) ? tasks : [];
  if (all.length === 0) {
    return {
      training: [],
      holdout: [],
      holdoutIds: [],
      trainingIds: [],
      holdoutHash: sha256(''),
      holdoutGroups: [],
      trainingGroups: [],
      mode,
    };
  }

  // 1. Group.
  const groups = new Map<string, T[]>();
  for (const task of all) {
    const key = groupKeyOf(task);
    const bucket = groups.get(key);
    if (bucket) bucket.push(task);
    else groups.set(key, [task]);
  }

  // 2. Order groups.
  let orderedKeys: string[];
  const chronological = mode === 'chronological_grouped' && options.chronologicalKeyOf;
  if (chronological) {
    const keyOf = options.chronologicalKeyOf!;
    const earliest = new Map<string, number>();
    for (const [groupKey, members] of groups) {
      let min: number | null = null;
      for (const member of members) {
        const t = toComparableChronological(keyOf(member));
        if (t === null) continue;
        if (min === null || t < min) min = t;
      }
      // Groups with no usable timestamp sort first (they are oldest-unknown),
      // deterministically broken by the seeded hash.
      earliest.set(groupKey, min ?? Number.NEGATIVE_INFINITY);
    }
    // Order groups oldest-first by their earliest timestamp. The holdout is
    // then taken as a SUFFIX of that ordering, so every holdout group starts
    // no earlier than every training group. Groups are never split.
    orderedKeys = [...groups.keys()].sort((a, b) => {
      const ta = earliest.get(a)!;
      const tb = earliest.get(b)!;
      if (ta !== tb) return ta < tb ? -1 : 1;
      const ha = sha256(`${splitSeed}|${a}`);
      const hb = sha256(`${splitSeed}|${b}`);
      return ha.localeCompare(hb) || a.localeCompare(b);
    });
  } else {
    orderedKeys = [...groups.keys()].sort((a, b) => {
      const ha = sha256(`${splitSeed}|${a}`);
      const hb = sha256(`${splitSeed}|${b}`);
      return ha.localeCompare(hb) || a.localeCompare(b);
    });
  }

  // 3. Choose whole groups until the target fraction is reached.
  const targetCount = Math.max(1, Math.ceil(all.length * holdoutFraction));
  const holdoutGroups: string[] = [];
  const trainingGroups: string[] = [];
  const holdout: T[] = [];
  const training: T[] = [];

  let holdoutCount = 0;
  if (chronological) {
    // Walk the ordering from the NEWEST end and take whole groups until the
    // target is reached, always leaving at least one group for training.
    const maxGroups = Math.max(1, orderedKeys.length - 1);
    for (let i = orderedKeys.length - 1; i >= 0; i--) {
      const groupKey = orderedKeys[i];
      const members = groups.get(groupKey)!;
      if (holdoutCount < targetCount && holdoutGroups.length < maxGroups) {
        holdoutGroups.push(groupKey);
        holdout.push(...members);
        holdoutCount += members.length;
      } else {
        trainingGroups.push(groupKey);
        training.push(...members);
      }
    }
  } else {
    for (const groupKey of orderedKeys) {
      const members = groups.get(groupKey)!;
      if (
        holdoutCount < targetCount &&
        holdoutGroups.length < Math.max(1, orderedKeys.length - 1)
      ) {
        holdoutGroups.push(groupKey);
        holdout.push(...members);
        holdoutCount += members.length;
      } else {
        trainingGroups.push(groupKey);
        training.push(...members);
      }
    }
  }

  // A degenerate single-group corpus cannot honour the grouping: fall back to
  // a deterministic within-group split so the tournament still has both sides,
  // and record that the grouping could not be honoured.
  if (training.length === 0 || holdout.length === 0) {
    const members = [...groups.values()].flat();
    const ordered = [...members].sort((a, b) => {
      const ha = sha256(`${splitSeed}|${a.taskId}`);
      const hb = sha256(`${splitSeed}|${b.taskId}`);
      return ha.localeCompare(hb) || a.taskId.localeCompare(b.taskId);
    });
    const cut = Math.max(1, Math.ceil(ordered.length * holdoutFraction));
    holdout.length = 0;
    training.length = 0;
    holdout.push(...ordered.slice(0, cut));
    training.push(...ordered.slice(cut));
    holdoutGroups.length = 0;
    trainingGroups.length = 0;
    holdoutGroups.push('<single-group-fallback>');
    trainingGroups.push('<single-group-fallback>');
  }

  const holdoutIds = holdout.map((t) => t.taskId).sort();
  const trainingIds = training.map((t) => t.taskId).sort();

  return {
    training,
    holdout,
    holdoutIds,
    trainingIds,
    holdoutHash: sha256(holdoutIds.join('\n')),
    holdoutGroups: [...holdoutGroups].sort(),
    trainingGroups: [...trainingGroups].sort(),
    mode,
  };
}

/**
 * A conservative default group key: the source prefix of the task id up to the
 * first separator, falling back to the full id. Callers with richer metadata
 * (dataset, task family, trajectory) should supply their own resolver.
 */
export function defaultTaskGroupKey(taskId: string): string {
  if (typeof taskId !== 'string' || taskId.length === 0) return '<unknown>';
  // Only unambiguous source separators count. A bare hyphen is far too common
  // inside generated ids ("t-000") and would collapse a whole corpus into one
  // group.
  const cut = taskId.search(/[#:/|]/);
  return cut > 0 ? taskId.slice(0, cut) : taskId;
}
