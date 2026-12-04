# Change Log

All notable changes to **Bookmark Bridge** are documented in this file.

## [1.5.2] - 2026-12-03

### Changed

- A bookmark is flagged **stale as soon as its line differs from the stored
  snippet** — including text appended at the end of the line or a trailing comment.
  Such lines used to be treated as "close enough" and showed no warning. Whitespace
  and indentation are still ignored, and a snippet that was stored truncated (it
  ends with `…`) is still compared as a prefix.

### Fixed

- *Re-align Bookmarks with Current Code* only moves a bookmark onto a line that
  holds the snippet exactly, instead of onto a line that merely starts the same.

## [1.5.1] - 2026-12-02

### Changed

- Bookmarks are **no longer re-anchored automatically**. When the code at a
  bookmarked line changes, the bookmark stays where it is and is flagged stale;
  text matching is only used by the explicit *Re-align Bookmarks with Current Code*
  command. This removes the case where two identical lines made a bookmark jump to
  the other one a second after it was flagged.

### Fixed

- A starred bookmark whose code snippet is missing now shows the orange **stale**
  warning icon instead of the yellow star. The starred state stays in the tooltip
  and in the Starred group.
- Editing a bookmarked line no longer moves the bookmark onto another line that
  happens to contain identical text. An in-place edit keeps the bookmark where it
  is and flags it stale; moving is left to *Re-align Bookmarks with Current Code*.
- Undoing an inserted line (`Ctrl+Z`) takes the bookmark back with it. A deletion
  that spans lines always moves the bookmark of its last line up, whatever column
  the deletion ends at — it no longer stays pinned one line below.
- Following the code is snappier: the verification pass runs 180 ms after an edit
  instead of 500 ms.
- Pressing Enter at the start of a bookmarked line always carries the bookmark down
  with the code, including when the editor reports the edit as a same-line rewrite
  instead of a plain insertion, and including pressing it **after the indentation**
  (that is where the caret usually sits) — only whitespace before the caret counts
  as "in front of the code". As a safety net the verification pass also follows
  the code **one line down** when the bookmark's own line became blank and the very
  next line holds exactly that snippet — it never looks further, so it cannot jump
  to a distant duplicate.

## [1.5.0] - 2026-11-27

### Changed

- The bookmarks file has **one fixed location**: `<workspace root>/.vscode/bookmarks.json`.
  It is never created automatically — the **Generate** button writes it and the
  **Import** button reads it; nothing looks for a file anywhere else.
- Every stored path is relative to the workspace root (the folder that contains
  `.vscode`), both when writing and when reading.
- Once the file exists, it is rewritten **only when the bookmark list actually
  changes** (a bookmark edited, added, removed, or its line moved by an edit) — an
  unrelated keystroke no longer touches it. If the file is deleted it stays deleted
  until the button is used again.
- Importing is read-only for the file but **replaces the whole list**: the JSON
  becomes the source of truth, nothing is merged.
- The file is no longer watched: editing `bookmarks.json` by hand changes nothing
  until Import is pressed.
- At startup the file is compared with the list of the window. If they differ, a
  prompt offers **Export (overwrite the file)** or **Import (replace the list)**.
  Ignoring it changes nothing: the window keeps working as usual and the next
  bookmark change rewrites the file. A window with no bookmarks simply adopts the
  file, and an unreadable file never overrides the list.
- Generating with an empty list is refused, so no empty JSON is created.

### Removed

- `codeBookmarks.persistToFile` and `codeBookmarks.persistenceFile` settings: the
  location and the write behaviour are fixed now.
- `Merge Bookmarks from JSON File…` (file picker), the *Open bookmarks JSON* button
  and the upward/downward file search added in 1.4.1.
- The automatic history backups (`bookmarks-backups/`). They are gone: the JSON
  file is only written, never copied.

## [1.4.1] - 2026-11-26

### Changed

- The stored snippet now keeps up to 160 characters (was 80), which makes matching
  noticeably safer on long lines. Existing 80-character snippets keep working; run
  *Refresh Stored Snippets of All Bookmarks* to rewrite them.

### Fixed

- Opening a **parent** folder no longer creates an empty bookmarks file up there:
  when the configured file does not exist, sub folders are searched level by level
  (up to two levels, at most 200 folders) and an existing
  `<project>/.vscode/bookmarks.json` is adopted instead. The shallowest level with
  a hit wins; if that level has several candidates the extension says so instead of
  guessing.

## [1.4.0] - 2026-11-23

### Changed

- Bookmarks are anchored by their **stored snippet instead of their line number**:
  after every edit the document is re-checked (debounced) and a bookmark is moved to
  the line that actually contains its code. Bulk rewrites — an AI assistant
  replacing whole blocks, a formatter, a paste — no longer scatter the list.
- Line numbers are verified when the extension starts, on every save and after the
  JSON file is loaded, so files changed while VS Code was closed are fixed too.

### Added

- Bookmarks whose code cannot be found anywhere are flagged **stale** (orange
  warning icon in the view, explained in the tooltip) instead of being moved to a
  random line. The flag clears itself once the code is back, or when the bookmark
  is re-pointed manually. It is stored as `"stale": true` in the JSON.
- `Show Bookmark Diagnostics`: prints the running version, when the last
  verification ran, and per bookmark the stored snippet, the real line text, the
  match score and the stale flag.

### Fixed

- Snippets are stored truncated (they end with `…`); matching now compares the
  beginning of the line instead of requiring the text verbatim, tolerates edits
  later on the same line, and never puts two bookmarks on one line.
- *Move Bookmark to Cursor Line* on the line a stale bookmark already sits on now
  **re-anchors** it (snippet refreshed, stale cleared) instead of refusing with
  "same line"; occupied lines and vanished bookmarks report their own messages.
- The verification pass no longer runs before the JSON file has been loaded, which
  made the warning icon flash for a second and then disappear.
- A bookmark pointing past the end of a shrunk file no longer interrupts the
  re-anchoring pass.

## [1.3.0] - 2026-11-19

### Added

- **Re-align Bookmarks with Current Code**: matches every bookmark against its
  stored snippet and moves it back to the right line, for lists that drifted after
  a large rewrite.
- **Move a Bookmark to This Line…**: put the cursor where the bookmark belongs, run
  the command, pick the bookmark — it is re-pointed at that line and its stored
  snippet is refreshed, so manual repairs also survive future edits. The view
  context menu offers the same as *Move Bookmark to Cursor Line*.
- **Refresh Stored Snippets of All Bookmarks**: re-reads every bookmark's snippet
  from the file on disk. Run it once after repairing a list by hand; it also fills
  in snippets for bookmarks that never had one.
- Automatic backups of the bookmarks JSON: a timestamped copy is written every five
  minutes into `bookmarks-backups/` next to the file (newest 20 kept), so an
  accidental mass deletion can be undone by hand.

### Fixed

- Bookmarks inside a rewritten block are no longer dropped. They are re-anchored to
  the same code (matched by the stored snippet) or kept at the start of the block,
  so editing a file — or letting an AI assistant rewrite it — no longer scrambles
  the bookmark list.

## [1.2.0] - 2026-11-11

### Added

- Star (favourite) bookmarks: hover a bookmark in the view and click the star
  button to mark it; starred bookmarks are drawn with a yellow star icon. The
  flag is kept in the bookmarks JSON as `"starred": true`.
- A **Starred** group at the top of the view collects every starred bookmark of
  the workspace (they stay in their file group as well), showing `file:line`
  next to each entry.
- A single **expand / collapse all** button in the view title: it shows *collapse*
  while the tree is expanded and flips to *expand* after collapsing. The
  `Expand All Bookmarks` / `Collapse All Bookmarks` commands are also in the
  command palette.
- A **grouping toggle** in the view title: switch between *grouped by file* (with
  the Starred group) and a **flat list** of every bookmark, sorted by file and
  line. The choice is remembered across windows.

### Changed

- The *merge bookmarks* button in the view title now uses the file-add icon.

### Removed

- The *Open bookmarks JSON file* button left the view title to make room for the
  grouping toggle. The `Open Bookmarks JSON File` command is still in the command
  palette.

### Fixed

- The bookmark under the cursor now gets the **native row highlight** again, and
  the highlight is removed as soon as the cursor leaves it: the item id is rotated
  so VS Code drops the selection (the API has no `clearSelection`). The row no
  longer stays selected — with its inline buttons visible — after you move away.
- A starred bookmark is visible twice (file group and Starred group); the Starred
  copy now mirrors the highlight of the selected row.
- Deleting every bookmark of a file now also removes that file's entry from the
  JSON file. Previously the entry was mistaken for another project's data and
  written back, so the bookmarks reappeared after a reload.
- The row selected by `Ctrl+Alt+B` is now cleared by the cursor sync like any other
  highlight instead of staying selected.
- The highlight no longer gets stuck on the file row after the tree state drifts: the
  open/closed bookkeeping is healed from VS Code (it only asks for the children of
  an open group), and expand/collapse events caused by internal refreshes are
  ignored. If the bookmark row cannot be revealed, the file row is highlighted
  instead, and clearing follows whichever row was selected.
- Expanding or collapsing a file group re-applies the cursor highlight immediately,
  so the bookmark row lights up without moving the cursor away first. While the
  group is collapsed the synced bookmark keeps updating even though several
  bookmarks share the same file row, so expanding always lands on the right line.
- The sync no longer force-expands a file group you collapsed; while such a group
  is collapsed its file row is highlighted instead.
- Repeated syncs of the same bookmark are skipped.
- The bookmark hover is now shown only in the *On hover* mode. It used to appear
  in the *end of line* and *start of line* modes as well, where the label is
  already visible.
- Corrected the 1.1.0 entry above (button icon and picker wording) and the
  matching README sections, which described the old cycling behaviour.

## [1.1.0] - 2026-11-10

### Changed

- Bookmark labels in the editor are now controlled by a single mode, chosen from
  a picker opened by the eye button in the view title, the status bar item, or
  `Ctrl+Alt+Shift+L`: *hidden*, *hover*, *end of line*, *start of line*. The
  picker marks the active mode.
- New *start of line* mode keeps the label visible on very long lines, where a
  label appended after the code would require horizontal scrolling.
- A status bar indicator (`Bookmark Bridge — Labels: …`) always shows the active
  mode; clicking it opens the mode picker.

### Removed

- The `codeBookmarks.labelDisplay` and `codeBookmarks.showLabelOnHover` settings.
  The mode is remembered globally and chosen from the UI, so there is only one
  place to control it. The default stays *hidden*.

## [1.0.2] - 2026-11-10

First public release. Published as `two-way-bookmarks` with the display name
*Bookmark Bridge — Two-Way Bookmarks*, because both `bookmark-bridge` and the
display name *Bookmark Bridge* are already reserved in the Marketplace.

### Added

- **Two-way navigation**: reveal the bookmark under the cursor in the Bookmarks
  view (`Ctrl+Alt+B`), with a nearest-bookmark fallback controlled by
  `codeBookmarks.revealDistance`.
- Automatic tree selection sync while the view is visible
  (`codeBookmarks.autoRevealInTree`), without stealing the editor focus.
- Bookmarks view in the activity bar, grouped by file, with inline actions to
  edit the label, clear the label and remove the bookmark.
- Line bookmarks with multi-cursor support, optional labels, next/previous
  navigation and quick pick lists (current file / all files).
- Gutter icon, line highlight and overview ruler in a soft blue that works in
  dark and light themes; labels can be inline or hover-only.
- Line numbers follow edits (inserts, deletions, line splits) and file renames.
- Real-time JSON persistence to `codeBookmarks.persistenceFile`
  (`${workspaceFolder}/.vscode/bookmarks.json` by default), watched for external
  changes and safe to share between projects.
- Merge bookmarks from any JSON file picked on disk, with a confirmation dialog
  that reports conflicts before touching the current bookmarks.
- Single **Bookmark Bridge** submenu in the editor context menu.
