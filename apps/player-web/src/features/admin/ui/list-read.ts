import { isInterrupted } from '../../../services/admin-connection.ts';
import { isCancelled } from '../../../services/invite-admin-api.ts';
import { listState } from './list-state.ts';

/** Puts an answer on screen. It says how many rows there are and the sentence for none, or nothing when the content shows anyway. */
type Paint<T> = ((answer: T) => readonly [count: number, emptyText: string]) | ((answer: T) => void);

/**
 * One list and its reads, on `listState`: the content (what holds the rows) is out of sight until a read has brought rows, so no
 * table can show its empty sentence before that. A read that is repeated keeps the rows on screen, and so does one that fails.
 * A failure is said here, where the rows would be. Only a lost connection is thrown on: the page's connection line names the page.
 */
export function listRead(options: {
  content: readonly HTMLElement[];
  retry: () => void;
  disposed: () => boolean;
  rows?: number;
  class?: string;
}) {
  /** The newest read: an older answer never paints over a newer one. */
  let ticket = 0;
  let hasRows = false;
  const state = listState({
    ...(options.rows ? { rows: options.rows } : {}),
    ...(options.class ? { class: options.class } : {}),
    retry: () => {
      state.loading();
      options.retry();
    },
  });
  const settle = (count: number, emptyText: string) => {
    hasRows = count > 0;
    for (const node of options.content) node.hidden = !hasRows;
    state.done(count, emptyText);
  };
  const reading = () => {
    if (state.kind !== 'loading' && !(hasRows && state.kind === 'rows')) state.loading();
  };
  for (const node of options.content) node.hidden = true;
  return {
    node: state.node,
    get hasRows() {
      return hasRows;
    },
    /** The page opens: the skeleton stands from the first moment, also while something else is read before this list. */
    opening() {
      ticket++;
      if (!hasRows) state.loading();
      else reading();
    },
    /**
     * Reads and paints. Resolves to false when nothing was painted (a failed, cancelled or overtaken read).
     */
    async read<T>(ask: () => Promise<T>, paint: Paint<T>): Promise<boolean> {
      const mine = ++ticket;
      reading();
      let answer: T;
      try {
        answer = await ask();
      } catch (caught) {
        if (options.disposed() || mine !== ticket) return false;
        if (isCancelled(caught) && hasRows) state.done(1, '');
        // A lost connection has its own line; its code would say here that this administrator has no access.
        else state.failed(isCancelled(caught) || isInterrupted(caught) ? null : caught);
        if (isInterrupted(caught)) throw caught;
        return false;
      }
      if (options.disposed() || mine !== ticket) return false;
      settle(...(paint(answer) ?? ([1, ''] as const)));
      return true;
    },
    /** The rows came or went another way (the answer of a save, a poll). */
    settle,
    /** What the content holds is not what was asked for: it goes out of sight; the state line stays. */
    drop() {
      hasRows = false;
      for (const node of options.content) node.hidden = true;
    },
    /** Signed out: back to "nothing has been read". */
    clear() {
      ticket++;
      hasRows = false;
      for (const node of options.content) node.hidden = true;
      state.done(1, '');
    },
  };
}
