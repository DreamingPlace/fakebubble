-- The cast DRAFT's history (Part 24b-8): web_cast_draft stays the one live row (its revision is the compare-and-swap counter of the
-- editor), and every draft write - a save, a file import, a restore - now also leaves ONE immutable row here, with the same
-- revision number the draft got. The cast file import is a three-way merge: a file names the draft revision it was exported from
-- (`base`), and the merge needs that revision's document back.
--
-- Nothing here is player data: no principal, world, conversation or operation id, no message. `member_id` / `session_id` say which
-- administrator wrote the revision (the console shows a mark and the label the owner gave, never an id); neither is a foreign key,
-- so removing a member or a session never touches the history. A document too large for a row is stored as the pointer of
-- cast-doc-store.ts (content addressed, in web_cast_docs), exactly like the draft and the publications.
--
-- Rows never change. Only the OLDEST may go: at least the newest 200 revisions are always kept (the trigger refuses anything
-- newer), and the business object prunes everything older than the newest 300 when it writes.
CREATE TABLE web_cast_draft_revisions (
  revision INTEGER PRIMARY KEY CHECK(revision>0),
  doc_json TEXT NOT NULL CHECK(json_valid(doc_json) AND length(doc_json)<=300000),
  digest TEXT NOT NULL CHECK(length(digest)=64),
  -- baseline: the draft as it was before its first recorded write (written by that write); save: the editor, 共创 adoption;
  -- import: a cast file (merge or replace), the old-data import, a profile import; restore: an older revision copied back.
  kind TEXT NOT NULL CHECK(kind IN ('baseline','save','import','restore')),
  from_revision INTEGER CHECK(from_revision IS NULL OR from_revision<revision),
  member_id TEXT,
  session_id TEXT,
  created_at INTEGER NOT NULL CHECK(created_at>=0),
  CHECK((kind='restore')=(from_revision IS NOT NULL))
) STRICT;
CREATE TRIGGER web_cast_draft_revisions_no_update BEFORE UPDATE ON web_cast_draft_revisions
BEGIN SELECT RAISE(ABORT,'WEB_CAST_HISTORY_IMMUTABLE'); END;
CREATE TRIGGER web_cast_draft_revisions_keep_recent BEFORE DELETE ON web_cast_draft_revisions
WHEN OLD.revision > (SELECT max(revision) FROM web_cast_draft_revisions)-200
BEGIN SELECT RAISE(ABORT,'WEB_CAST_HISTORY_IMMUTABLE'); END;
