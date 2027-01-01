import type { Clock } from '../../../packages/contracts/index.ts';
import { DetailedError, ensure } from '../../../packages/domain/errors.ts';
import type { RecentNewsItem } from '../../../packages/contracts/recent-news.ts';
import type { BusinessStore } from '../platform/store-contract.ts';
import { cardTextOk, typedNews, type CardChange } from './web-card-tidy-fields.ts';
import type { CardTidyResult } from './web-card-tidy.ts';

/**
 * 整理台: the staged result of AI 整理入卡, one open per character. It holds the proposals of every run since it was opened, what an
 * administrator typed in their place, and the 已核对 and 撤回 marks. This class keeps the rows and the rules; who may act, the
 * transaction and the character draft belong to its caller (`WebCocreationRelations`). Every change raises `revision`, and every action
 * names the revision it was made at, so nobody saves, writes or drops a proposal that was not on their screen.
 */
type DeskRow = { id: string; character_id: string; revision: number; opened_at: number };
type NoteRow = { n: number; submission_id: string; ordinal: number; adopted_at: number | null };
type ItemRow = {
  n: number;
  kind: 'append' | 'replace' | 'left_out';
  notes_json: string;
  proposal_json: string;
  edit_json: string | null;
  checked: number;
  taken_back: number;
};
/** The one adoption path of an answer (mark, reward, audit, status), and its undo. */
type AnswerMarks = {
  adopt: (actorId: string, submissionId: string, ordinal: number) => void;
  takeBack: (actorId: string, submissionId: string, ordinal: number) => void;
};
/** A proposal as it would be written: the administrator's text where there is one. `id` is its number on the desk. */
export type DeskChange = CardChange & { id: number };

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const keysAre = (value: Record<string, unknown>, keys: string) => Object.keys(value).sort().join(',') === keys;

const proposalOf = ({ n, kind, notes_json, proposal_json }: ItemRow) =>
  ({ id: n, ...JSON.parse(proposal_json), kind, notes: JSON.parse(notes_json) }) as DeskChange;
type Edit = { text: string } | { player: string; reply: string[] } | { item: RecentNewsItem };
const editOf = ({ edit_json }: ItemRow) => (edit_json === null ? null : (JSON.parse(edit_json) as Edit));

/** What was typed in place of a proposal, in the shape of that proposal; `null` is the proposal as the model wrote it. */
function typedEdit(value: unknown, change: DeskChange): Edit | null {
  if (value === null) return null;
  const keys = 'player' in change ? 'player,reply' : 'item' in change ? 'item' : 'text';
  ensure(isObject(value) && keysAre(value, keys), 'INVALID_REQUEST');
  const line = (raw: unknown) => {
    const text = typeof raw === 'string' ? raw.trim() : raw;
    ensure(cardTextOk(text), 'CARD_DESK_TEXT_INVALID');
    return text;
  };
  if ('item' in change) {
    const { item } = value;
    ensure(isObject(item), 'INVALID_REQUEST');
    const { lasting } = item;
    const typed = typedNews({
      ...item,
      text: line(item.text),
      ...(isObject(lasting) ? { lasting: { ...lasting, text: line(lasting.text) } } : {}),
    });
    ensure(typed, 'INVALID_REQUEST');
    if ('reason' in typed)
      throw new DetailedError('CARD_DESK_FIELD_INVALID', { items: [{ id: change.id, reason: typed.reason }] });
    return typed;
  }
  if (!('player' in change)) return { text: line(value.text) };
  ensure(Array.isArray(value.reply) && value.reply.length >= 1 && value.reply.length <= 2, 'CARD_DESK_TEXT_INVALID');
  return { player: line(value.player), reply: value.reply.map(line) };
}

export class WebCardDesk {
  private readonly store: BusinessStore;
  private readonly clock: Clock;
  private readonly marks: AnswerMarks;
  private readonly nextId: () => string;
  constructor(store: BusinessStore, clock: Clock, marks: AnswerMarks, nextId: () => string) {
    this.store = store;
    this.clock = clock;
    this.marks = marks;
    this.nextId = nextId;
  }
  installed() {
    return this.store.has('web_card_desk_schema', 'table');
  }
  private notes(id: string) {
    return this.store.all<NoteRow>(
      'SELECT n,submission_id,ordinal,adopted_at FROM web_card_desk_notes WHERE desk_id=? ORDER BY n',
      id,
    );
  }
  private items(id: string) {
    return this.store.all<ItemRow>('SELECT * FROM web_card_desk_items WHERE desk_id=? ORDER BY n', id);
  }

  /** One run's proposals, on the open desk of the character or on a new one. Runs in the transaction that records the run's bill. */
  add(characterId: string, result: CardTidyResult) {
    const now = this.clock.now();
    const open = this.store.get<DeskRow>('SELECT * FROM web_card_desks WHERE character_id=?', characterId);
    const id = open?.id ?? this.nextId();
    if (open) this.store.run('UPDATE web_card_desks SET revision=revision+1 WHERE id=?', id);
    else this.store.run('INSERT INTO web_card_desks VALUES (?,?,1,?)', id, characterId, now);
    const known = this.notes(id);
    let last = known.at(-1)?.n ?? 0;
    // A note another run already brought keeps its number.
    const numbers = result.notes.map((note) => {
      const there = known.find((row) => row.submission_id === note.id && row.ordinal === note.ordinal);
      if (there) return there.n;
      last += 1;
      this.store.run('INSERT INTO web_card_desk_notes VALUES (?,?,?,?,NULL)', id, last, note.id, note.ordinal);
      return last;
    });
    let item = this.items(id).at(-1)?.n ?? 0;
    const insert = (kind: ItemRow['kind'], notes: number[], proposal: object) => {
      item += 1;
      this.store.run(
        'INSERT INTO web_card_desk_items(desk_id,n,kind,notes_json,proposal_json) VALUES (?,?,?,?,?)',
        id,
        item,
        kind,
        JSON.stringify(notes.map((n) => numbers[n - 1])),
        JSON.stringify(proposal),
      );
    };
    for (const { kind, notes, ...proposal } of result.changes) insert(kind, notes, proposal);
    for (const { note, ...left } of result.leftOut) insert('left_out', [note], left);
  }

  private view(desk: DeskRow) {
    const items = this.items(desk.id);
    return {
      id: desk.id,
      characterId: desk.character_id,
      revision: desk.revision,
      openedAt: desk.opened_at,
      notes: this.notes(desk.id).map(({ n, submission_id, ordinal }) => ({ n, id: submission_id, ordinal })),
      changes: items
        .filter((item) => item.kind !== 'left_out')
        .map((item) => ({
          ...proposalOf(item),
          edit: editOf(item),
          checked: item.checked === 1,
          takenBack: item.taken_back === 1,
        })),
      leftOut: items
        .filter((item) => item.kind === 'left_out')
        .map((item) => ({
          note: (JSON.parse(item.notes_json) as number[])[0]!,
          ...(JSON.parse(item.proposal_json) as { detail: string; reason: string }),
        })),
    };
  }
  /** The open desks of the characters `mayEdit` lets through, oldest first. */
  list(mayEdit: (characterId: string) => boolean) {
    return this.store
      .all<DeskRow>('SELECT * FROM web_card_desks ORDER BY opened_at,id')
      .filter((desk) => mayEdit(desk.character_id))
      .map((desk) => this.view(desk));
  }
  read(id: string) {
    return this.view(this.row(id));
  }
  row(id: string) {
    const desk = this.store.get<DeskRow>('SELECT * FROM web_card_desks WHERE id=?', id);
    ensure(desk, 'NOT_FOUND');
    return desk;
  }

  /**
   * What an administrator decided: their text and marks are stored, and every note a kept proposal uses is 已采用 through the one adoption
   * path, which pays a note once whatever happens later. Refused (CARD_DESK_UNCHECKED, with the proposals' numbers) while any replacement
   * on the desk, sent or not, is neither 已核对 nor taken back. Answers the kept proposals, as they would be written.
   */
  settle(desk: DeskRow, decisions: unknown, actorId: string): DeskChange[] {
    ensure(Array.isArray(decisions), 'INVALID_REQUEST');
    const proposals = new Map(
      this.items(desk.id)
        .filter((item) => item.kind !== 'left_out')
        .map((item) => [item.n, item]),
    );
    for (const raw of decisions as unknown[]) {
      ensure(isObject(raw) && keysAre(raw, 'checked,edit,id,takenBack'), 'INVALID_REQUEST');
      const { id, edit, checked, takenBack } = raw;
      // Each proposal once: one that was decided has left the map.
      const item = proposals.get(id as number);
      ensure(item && typeof checked === 'boolean' && typeof takenBack === 'boolean', 'INVALID_REQUEST');
      proposals.delete(item.n);
      const typed = typedEdit(edit, proposalOf(item));
      this.store.run(
        'UPDATE web_card_desk_items SET edit_json=?,checked=?,taken_back=? WHERE desk_id=? AND n=?',
        typed && JSON.stringify(typed),
        Number(checked),
        Number(takenBack),
        desk.id,
        item.n,
      );
    }
    const kept = this.items(desk.id).filter((item) => item.kind !== 'left_out' && item.taken_back === 0);
    const unchecked = kept.filter((item) => item.kind === 'replace' && item.checked === 0).map((item) => item.n);
    if (unchecked.length > 0) throw new DetailedError('CARD_DESK_UNCHECKED', { items: unchecked });
    const changes = kept.map((item) => ({ ...proposalOf(item), ...editOf(item) }) as DeskChange);
    const used = new Set(changes.flatMap((change) => change.notes));
    for (const note of this.notes(desk.id))
      if (used.has(note.n)) this.mark(desk.id, note, actorId);
      else this.unmark(desk.id, note, actorId);
    this.store.run('UPDATE web_card_desks SET revision=revision+1 WHERE id=?', desk.id);
    return changes;
  }
  private adoptedAt({ submission_id, ordinal }: NoteRow) {
    return (
      this.store.get<{ adopted_at: number | null }>(
        'SELECT adopted_at FROM web_cocreation_answers WHERE submission_id=? AND ordinal=?',
        submission_id,
        ordinal,
      )?.adopted_at ?? null
    );
  }
  /** A note that is 已采用 already stays as it is: a mark another path set is not this desk's to take back. */
  private mark(id: string, note: NoteRow, actorId: string) {
    if (this.adoptedAt(note) !== null) return;
    this.marks.adopt(actorId, note.submission_id, note.ordinal);
    this.store.run(
      'UPDATE web_card_desk_notes SET adopted_at=? WHERE desk_id=? AND n=?',
      this.adoptedAt(note),
      id,
      note.n,
    );
  }
  /** As 取消采用, for a mark this desk set and that still stands. */
  private unmark(id: string, note: NoteRow, actorId: string) {
    if (note.adopted_at === null) return;
    if (this.adoptedAt(note) === note.adopted_at) this.marks.takeBack(actorId, note.submission_id, note.ordinal);
    this.store.run('UPDATE web_card_desk_notes SET adopted_at=NULL WHERE desk_id=? AND n=?', id, note.n);
  }

  /** 放弃: the notes this desk marked go back, and the desk closes. */
  drop(desk: DeskRow, actorId: string) {
    for (const note of this.notes(desk.id)) this.unmark(desk.id, note, actorId);
    this.close(desk.id);
  }
  /** A closed desk leaves nothing behind: its text is in the draft, or was dropped. */
  close(id: string) {
    for (const table of ['web_card_desk_items', 'web_card_desk_notes'])
      this.store.run(`DELETE FROM ${table} WHERE desk_id=?`, id);
    this.store.run('DELETE FROM web_card_desks WHERE id=?', id);
  }
}
