import * as path from 'path';
import * as vscode from 'vscode';

/** How the file on disk relates to the bookmarks this window holds. */
export type StartupFileState =
  | { status: 'no-file' | 'invalid' | 'same' }
  | { status: 'adopted'; count: number }
  | { status: 'differs'; fileCount: number; memoryCount: number };

export interface Bookmark {
  /** Zero-based line number. */
  line: number;
  /** Zero-based column of the cursor when the bookmark was created. */
  column: number;
  /** Optional user defined label. */
  label?: string;
  /** Snippet of the bookmarked line, used by the tree view when the file is closed. */
  preview?: string;
  /** True when the snippet could not be found in the file any more. */
  stale?: boolean;
  /** Transient: the bookmarked line itself was edited (never persisted). */
  touched?: boolean;
  /** Starred ("favourite") bookmarks are marked with a yellow star. */
  starred?: boolean;
}

export interface FileBookmarks {
  uri: vscode.Uri;
  bookmarks: Bookmark[];
}

/** One entry of the exported JSON file. */
interface PersistedEntry {
  path: string;
  bookmarks: PersistedBookmark[];
}

interface PersistedBookmark {
  line: number;
  column: number;
  label?: string;
  preview?: string;
  starred?: boolean;
  stale?: boolean;
}

const STORAGE_KEY = 'codeBookmarks.data';
/**
 * How much of the bookmarked line is stored. The snippet is the anchor used to
 * re-find the code after edits, so longer is more precise; the ellipsis marks a
 * truncated value and is ignored when matching.
 */
const MAX_PREVIEW_LENGTH = 160;
/** The one and only location of the bookmarks file, relative to the workspace root. */
const BOOKMARKS_FILE = '.vscode/bookmarks.json';

export function makePreview(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_PREVIEW_LENGTH ? `${trimmed.slice(0, MAX_PREVIEW_LENGTH)}\u2026` : trimmed;
}

const byLine = (a: Bookmark, b: Bookmark): number => a.line - b.line;

/** True when two bookmark lists are identical (used to skip needless writes). */
function sameBookmarks(a: Bookmark[], b: Bookmark[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  for (let index = 0; index < a.length; index++) {
    const left = a[index];
    const right = b[index];
    if (
      left.line !== right.line ||
      left.column !== right.column ||
      left.label !== right.label ||
      left.preview !== right.preview ||
      Boolean(left.starred) !== Boolean(right.starred) ||
      Boolean(left.stale) !== Boolean(right.stale) ||
      // Transient, but it must reach the store so the verification pass can see
      // that this line was edited in place.
      Boolean(left.touched) !== Boolean(right.touched)
    ) {
      return false;
    }
  }
  return true;
}

/** Collapses whitespace and case so stored previews can be compared to code. */
function normalizeText(value: string): string {
  return value.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Previews longer than this are stored truncated, ending with an ellipsis. */
const TRAILING_ELLIPSIS = /(?:…|\.\.\.)$/;

/**
 * How well a line matches a stored preview: 1 = identical, ~0.95 = the preview is
 * contained in the line (the usual truncated case), lower = the line starts the
 * same way but was edited further on, 0 = unrelated.
 */
function lineMatchScore(text: string, target: string): number {
  if (!text || !target) {
    return 0;
  }
  if (text === target) {
    return 1;
  }
  if (text.includes(target)) {
    // `text.includes` alone would match a 3-char preview everywhere, so require a
    // minimum amount of information before trusting it.
    return target.length >= 6 ? 0.96 : 0;
  }

  // Same beginning, but the line changed later on (truncated preview, renamed
  // suffix, extra arguments, ...). Compare the common prefix.
  let matched = 0;
  const max = Math.min(text.length, target.length);
  while (matched < max && text[matched] === target[matched]) {
    matched++;
  }
  if (matched < 12) {
    return 0;
  }
  const ratio = matched / max;
  return ratio >= 0.6 ? 0.5 + ratio * 0.3 : 0;
}

/**
 * Finds the line that best matches a stored preview. Previews are truncated (they
 * end with an ellipsis) and code may have been edited since, so this compares
 * prefixes instead of requiring an exact line.
 */
function previewNeedle(preview: string): string {
  return normalizeText(preview).replace(TRAILING_ELLIPSIS, '').trim();
}

/**
 * True when the line still holds exactly the stored snippet. Whitespace and
 * indentation are ignored (the snippet is stored trimmed), but any other change —
 * including text appended at the end of the line — means the bookmark is stale.
 * A snippet that was stored truncated (it ends with an ellipsis) may only be
 * compared as a prefix, since the rest of the line was never saved.
 */
function lineHoldsPreview(lineText: string, preview: string | undefined): boolean {
  const raw = (preview ?? '').trim();
  const target = previewNeedle(raw);
  if (!target) {
    return true;
  }
  const text = normalizeText(lineText);
  if (text === target) {
    return true;
  }
  return TRAILING_ELLIPSIS.test(raw) && text.startsWith(target);
}

function findPreviewLine(
  lineCount: number,
  lineAt: (index: number) => string,
  preview: string,
  prefer: number
): number | undefined {
  const target = previewNeedle(preview);
  if (target.length < 3 || lineCount > 20000) {
    return undefined;
  }

  let best: number | undefined;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let index = 0; index < lineCount; index++) {
    // Only a line that holds the snippet exactly counts — a line that merely
    // starts with it (edited further on) is not "the same code" any more.
    if (!lineHoldsPreview(lineAt(index), preview)) {
      continue;
    }
    const distance = Math.abs(index - prefer);
    if (distance < bestDistance) {
      bestDistance = distance;
      best = index;
    }
  }

  return best;
}

function normalize(bookmark: Bookmark): Bookmark {
  const label = bookmark.label?.trim();
  return {
    line: Math.max(0, Math.trunc(bookmark.line)),
    column: Math.max(0, Math.trunc(bookmark.column ?? 0)),
    label: label ? label : undefined,
    preview: bookmark.preview,
    starred: bookmark.starred ? true : undefined,
    stale: bookmark.stale ? true : undefined,
  };
}

function fromPersisted(raw: PersistedBookmark): Bookmark | undefined {
  if (!raw || typeof raw.line !== 'number' || !Number.isFinite(raw.line)) {
    return undefined;
  }
  const bookmark: Bookmark = {
    line: Math.max(0, Math.trunc(raw.line)),
    column: typeof raw.column === 'number' ? Math.max(0, Math.trunc(raw.column)) : 0,
  };
  if (typeof raw.label === 'string' && raw.label.trim()) {
    bookmark.label = raw.label.trim();
  }
  if (typeof raw.preview === 'string' && raw.preview.trim()) {
    bookmark.preview = raw.preview;
  }
  if (raw.starred === true) {
    bookmark.starred = true;
  }
  if (raw.stale === true) {
    bookmark.stale = true;
  }
  return bookmark;
}

function toPersisted(bookmark: Bookmark): PersistedBookmark {
  const result: PersistedBookmark = { line: bookmark.line, column: bookmark.column };
  if (bookmark.label) {
    result.label = bookmark.label;
  }
  if (bookmark.preview) {
    result.preview = bookmark.preview;
  }
  if (bookmark.starred) {
    result.starred = true;
  }
  return result;
}

/**
 * The single fixed location of the bookmarks file:
 * `<workspace root>/.vscode/bookmarks.json`. There is no other place to look.
 */
function bookmarksFileUri(): vscode.Uri | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return undefined;
  }
  return vscode.Uri.joinPath(folder.uri, ...BOOKMARKS_FILE.split('/'));
}

/** Base of every stored path: the folder that contains `.vscode`. */
function baseDirOf(file: vscode.Uri): string {
  return path.dirname(path.dirname(file.fsPath));
}

/**
 * Accepts the `{ "files": [ { "path", "bookmarks" } ] }` shape as well as a
 * plain `{ "<path>": [ ... ] }` map, so hand edited files keep working.
 */
function parseEntries(text: string): PersistedEntry[] | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return undefined;
  }
  if (!data || typeof data !== 'object') {
    return undefined;
  }

  const entries: PersistedEntry[] = [];
  const files = Array.isArray((data as { files?: unknown }).files)
    ? ((data as { files: unknown[] }).files as unknown[])
    : Array.isArray(data)
      ? (data as unknown[])
      : undefined;

  if (files) {
    for (const raw of files) {
      const entry = raw as Partial<PersistedEntry>;
      if (!entry || typeof entry.path !== 'string' || !Array.isArray(entry.bookmarks)) {
        continue;
      }
      entries.push({ path: entry.path, bookmarks: entry.bookmarks });
    }
    return entries;
  }

  for (const [key, value] of Object.entries(data as Record<string, unknown>)) {
    if (Array.isArray(value)) {
      entries.push({ path: key, bookmarks: value as PersistedBookmark[] });
    }
  }
  return entries;
}

/**
 * Holds all bookmarks of the workspace, keeps the stored line numbers in sync
 * while the user edits, and (optionally) mirrors everything into a JSON file in
 * real time.
 */
export class BookmarkManager implements vscode.Disposable {
  private readonly store = new Map<string, Bookmark[]>();
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  private readonly disposables: vscode.Disposable[] = [];
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** Debounced per-document re-anchoring, see `resolveDocument`. */
  private readonly resolveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Timestamp of the last verification pass, shown by the diagnostics command. */
  private lastResolveAt: number | undefined;
  private lastResolveSummary: { at: number; moved: number; stale: number } | undefined;

  /** Last verification pass, for the diagnostics output. */
  getLastResolve(): { at: number; moved: number; stale: number } | undefined {
    return this.lastResolveSummary;
  }

  /** Entries of the JSON file that belong to other workspaces; kept verbatim. */
  private foreignEntries: PersistedEntry[] = [];
  /**
   * Paths this workspace has ever written to the file. Needed to tell "another
   * project's entry" apart from "an entry of mine whose last bookmark was just
   * deleted" — the latter has to be dropped, not preserved.
   */
  private readonly knownPaths = new Set<string>();
  private persistUri: vscode.Uri | undefined;
  private lastWrittenText: string | undefined;
  private startupCheck: Promise<StartupFileState>;
  /** Set while importing, so a read-only import never rewrites the file. */
  private suppressFileWrite = false;
  /** Short description of the last text change, for the diagnostics output. */
  private lastEdit: string | undefined;
  /** The last few changes with the resulting bookmark lines. */
  private readonly recentEdits: string[] = [];

  /** Last text change seen by the line tracker, for the diagnostics output. */
  getLastEdit(): string | undefined {
    return this.lastEdit;
  }

  /** Recent changes and how they moved the bookmarks, newest first. */
  getRecentEdits(): string[] {
    return this.recentEdits.slice();
  }


  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.loadWorkspaceState();
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => this.trackEdits(e)),
      vscode.workspace.onDidSaveTextDocument((document) => this.resolveDocument(document)),
      vscode.workspace.onDidRenameFiles((e) => this.trackRenames(e)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.startupCheck = this.reconcileOnStartup();
      })
    );
    this.startupCheck = this.reconcileOnStartup();

    // Files may have been edited while the extension was not running (branch
    // switch, another tool). Verify them once the workspace has settled.
    const startupTimer = setTimeout(() => {
      this.resolveTimers.delete('#startup');
      void this.resolveAll();
    }, 1500);
    this.resolveTimers.set('#startup', startupTimer);
  }

  // ---------------------------------------------------------------- queries

  get(uri: string): Bookmark[] {
    return this.store.get(uri) ?? [];
  }

  has(uri: string, line: number): boolean {
    return this.get(uri).some((b) => b.line === line);
  }

  find(uri: string, line: number): Bookmark | undefined {
    return this.get(uri).find((b) => b.line === line);
  }

  getAll(): FileBookmarks[] {
    const result: FileBookmarks[] = [];
    for (const [key, bookmarks] of this.store) {
      if (bookmarks.length === 0) {
        continue;
      }
      result.push({ uri: vscode.Uri.parse(key), bookmarks: bookmarks.slice() });
    }
    return result;
  }

  isEmpty(): boolean {
    return this.getAll().length === 0;
  }

  /** Fixed path of the bookmarks file, `undefined` without an open folder. */
  getBookmarksFile(): vscode.Uri | undefined {
    return bookmarksFileUri();
  }

  /**
   * Writes every bookmark to the fixed path. This is the **only** code path that
   * may create the file; nothing generates it automatically.
   */
  async generateBookmarksFile(): Promise<'ok' | 'empty' | 'no-folder' | 'error'> {
    const file = bookmarksFileUri();
    if (!file) {
      return 'no-folder';
    }
    if (this.isEmpty()) {
      return 'empty';
    }
    this.persistUri = file;
    return (await this.writeFile('manual')) ? 'ok' : 'error';
  }

  /**
   * Reads the fixed path and merges it into the list. Never creates, writes or
   * overwrites the file.
   */
  async importBookmarksFile(): Promise<
    | { status: 'ok'; count: number; skipped: number }
    | { status: 'missing' | 'no-folder' | 'invalid' | 'empty' }
  > {
    const file = bookmarksFileUri();
    if (!file) {
      return { status: 'no-folder' };
    }

    let text: string;
    try {
      text = Buffer.from(await vscode.workspace.fs.readFile(file)).toString('utf8');
    } catch {
      return { status: 'missing' };
    }

    const entries = parseEntries(text);
    if (!entries) {
      return { status: 'invalid' };
    }

    const { imported } = await this.resolveEntries(entries);
    const fromFile: FileBookmarks[] = [...imported].map(([key, bookmarks]) => ({
      uri: vscode.Uri.parse(key),
      bookmarks,
    }));
    const total = fromFile.reduce((sum, entry) => sum + entry.bookmarks.length, 0);
    if (total === 0) {
      return { status: 'empty' };
    }

    // Import replaces the whole list: the file is the source of truth.
    this.suppressFileWrite = true;
    try {
      this.store.clear();
      let count = 0;
      for (const entry of fromFile) {
        if (entry.bookmarks.length === 0) {
          continue;
        }
        this.store.set(entry.uri.toString(), entry.bookmarks.map(normalize).sort(byLine));
        count += entry.bookmarks.length;
      }

      // The file on disk is now exactly what we hold, so later edits may write
      // again without clobbering a hand-made change.
      this.lastWrittenText = text;
      this.changed();
      return { status: 'ok', count, skipped: entries.length - fromFile.length };
    } finally {
      this.suppressFileWrite = false;
    }
  }

  // -------------------------------------------------------------- mutations

  add(uri: string, bookmark: Bookmark): void {
    const next = this.get(uri).filter((b) => b.line !== bookmark.line);
    next.push(normalize(bookmark));
    next.sort(byLine);
    this.store.set(uri, next);
    this.changed();
  }

  setLabel(uri: string, line: number, label: string | undefined): void {
    const bookmarks = this.get(uri);
    const target = bookmarks.find((b) => b.line === line);
    if (!target) {
      return;
    }
    target.label = label?.trim() ? label.trim() : undefined;
    this.changed();
  }

  /**
   * Moves a bookmark to another line of the same file and refreshes the snippet
   * that is stored with it, so the bookmark is anchored to its code again.
   *
   * Requesting the line the bookmark already sits on re-anchors it in place
   * (`'refreshed'`) — that is how a stale bookmark is "re-pointed" after the code
   * on its line changed.
   */
  moveBookmark(
    uri: string,
    fromLine: number,
    toLine: number,
    preview?: string
  ): 'moved' | 'refreshed' | 'occupied' | 'missing' {
    const bookmarks = this.get(uri);
    const source = bookmarks.find((b) => b.line === fromLine);
    if (!source) {
      return 'missing';
    }

    if (fromLine === toLine) {
      source.column = 0;
      source.stale = undefined;
      if (preview !== undefined) {
        source.preview = preview.trim() ? preview : undefined;
      }
      this.changed();
      return 'refreshed';
    }

    if (bookmarks.some((b) => b.line === toLine)) {
      return 'occupied';
    }

    source.line = toLine;
    source.column = 0;
    source.stale = undefined;
    if (preview !== undefined) {
      source.preview = preview.trim() ? preview : undefined;
    }
    this.store.set(uri, bookmarks.sort(byLine));
    this.changed();
    return 'moved';
  }

  /** Toggles the star of a bookmark and returns the new state. */
  toggleStar(uri: string, line: number): boolean {
    const target = this.find(uri, line);
    if (!target) {
      return false;
    }
    const starred = !target.starred;
    target.starred = starred ? true : undefined;
    this.changed();
    return starred;
  }

  remove(uri: string, line: number): void {
    const bookmarks = this.get(uri);
    if (!bookmarks.some((b) => b.line === line)) {
      return;
    }
    const next = bookmarks.filter((b) => b.line !== line);
    if (next.length === 0) {
      this.store.delete(uri);
    } else {
      this.store.set(uri, next);
    }
    this.changed();
  }

  removeFile(uri: string): void {
    if (!this.store.has(uri)) {
      return;
    }
    this.store.delete(uri);
    this.changed();
  }

  removeAll(): void {
    if (this.store.size === 0) {
      return;
    }
    this.store.clear();
    this.changed();
  }

  /** Updates the cached preview snippet of a bookmark. */
  updatePreview(uri: string, line: number, preview: string | undefined): void {
    const target = this.find(uri, line);
    if (!target || target.preview === preview) {
      return;
    }
    target.preview = preview;
    this.changed();
  }

  // ------------------------------------------------- workspace state (fast)

  private loadWorkspaceState(): void {
    const raw = this.context.workspaceState.get<Record<string, Bookmark[]>>(STORAGE_KEY, {});
    for (const [uri, bookmarks] of Object.entries(raw ?? {})) {
      if (!Array.isArray(bookmarks) || bookmarks.length === 0) {
        continue;
      }
      this.store.set(uri, bookmarks.map(normalize).sort(byLine));
    }
  }

  async saveNow(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
    }
    const data: Record<string, Bookmark[]> = {};
    for (const [uri, bookmarks] of this.store) {
      if (bookmarks.length > 0) {
        data[uri] = bookmarks;
      }
    }
    await this.context.workspaceState.update(STORAGE_KEY, data);
    await this.writeFile('auto');
  }

  /**
   * Re-attaches bookmarks to their code by matching the stored preview text
   * against the current file contents. Recovers lists that drifted after large
   * rewrites (for example generated code).
   */
  async realignWithFiles(): Promise<{ moved: number; unmatched: number; checked: number }> {
    let moved = 0;
    let unmatched = 0;
    let checked = 0;

    for (const [key, bookmarks] of [...this.store]) {
      const uri = vscode.Uri.parse(key);
      let text: string;
      try {
        text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);

      // First pass: which bookmarks already sit on their code? They claim their
      // line, so a stale bookmark cannot steal a line that is already correct.
      const keep = new Set<Bookmark>();
      const used = new Set<number>();
      for (const bookmark of bookmarks) {
        const target = previewNeedle(bookmark.preview ?? '');
        if (!target) {
          // Nothing to compare against: leave old bookmarks alone instead of
          // marking them stale.
          keep.add(bookmark);
          used.add(bookmark.line);
          continue;
        }
        if (lineHoldsPreview(lines[bookmark.line] ?? '', bookmark.preview)) {
          keep.add(bookmark);
          used.add(bookmark.line);
          bookmark.stale = undefined;
        }
      }

      // Second pass: move the rest onto the line that matches their snippet.
      const next: Bookmark[] = [];
      for (const bookmark of bookmarks) {
        checked++;
        if (keep.has(bookmark)) {
          next.push(bookmark);
          continue;
        }

        const found = findPreviewLine(
          lines.length,
          (index) => lines[index],
          bookmark.preview ?? '',
          bookmark.line
        );
        if (found !== undefined && !used.has(found)) {
          next.push({ ...bookmark, line: found, column: 0, stale: undefined });
          used.add(found);
          moved++;
        } else {
          next.push(found === undefined ? { ...bookmark, stale: true } : bookmark);
          used.add(bookmark.line);
          if (found === undefined) {
            unmatched++;
          }
        }
      }

      this.store.set(key, next.sort(byLine));
    }

    if (moved > 0) {
      this.changed();
    }
    return { moved, unmatched, checked };
  }

  /**
   * Re-reads the stored snippet of every bookmark from the file's current text.
   * Used to "stamp" a hand-repaired list, so later edits and `Re-align` have an
   * anchor to work with.
   */
  async refreshPreviews(): Promise<{ updated: number; cleared: number; checked: number }> {
    let updated = 0;
    let cleared = 0;
    let checked = 0;

    for (const [key, bookmarks] of [...this.store]) {
      const uri = vscode.Uri.parse(key);
      let text: string;
      try {
        text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
      } catch {
        continue;
      }
      const lines = text.split(/\r?\n/);

      for (const bookmark of bookmarks) {
        checked++;
        const line = lines[bookmark.line];
        if (line === undefined) {
          continue;
        }
        const preview = makePreview(line);
        if (preview) {
          if (bookmark.preview !== preview) {
            bookmark.preview = preview;
            updated++;
          }
          bookmark.stale = undefined;
        } else if (bookmark.preview) {
          bookmark.preview = undefined;
          cleared++;
        }
      }
    }

    if (updated + cleared > 0) {
      this.changed();
    }
    return { updated, cleared, checked };
  }

  /**
   * Human readable state of every bookmark of a file: what the extension stored,
   * what the document actually contains, the match score and the stale flag.
   * Used by the diagnostics command when anchoring misbehaves.
   */
  describeBookmarks(key: string, lineCount: number, lineAt: (index: number) => string): string[] {
    const rows: string[] = [];
    for (const bookmark of this.get(key)) {
      const target = previewNeedle(bookmark.preview ?? '');
      const actual = bookmark.line < lineCount ? lineAt(bookmark.line).trim() : '<line out of range>';
      const holds = bookmark.line < lineCount
        ? lineHoldsPreview(lineAt(bookmark.line), bookmark.preview)
        : false;
      const found = target
        ? findPreviewLine(lineCount, lineAt, bookmark.preview ?? '', bookmark.line)
        : undefined;
      rows.push(
        [
          `line ${bookmark.line + 1}`,
          `preview "${bookmark.preview ?? ''}"`,
          `actual "${actual}"`,
          `line ${holds ? 'matches' : 'differs'}`,
          `same code found at ${found === undefined ? 'none' : String(found + 1)}`,
          `stale ${bookmark.stale ? 'yes' : 'no'}`,
        ].join(' | ')
      );
    }
    return rows;
  }

  private changed(): void {
    this.onDidChangeEmitter.fire();
    this.scheduleSave();
  }

  private scheduleSave(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
    }
    this.saveTimer = setTimeout(() => {
      this.saveTimer = undefined;
      void this.saveNow();
    }, 250);
  }

  // --------------------------------------------------------- JSON file sync

  /**
   * Reads the fixed file once at startup and compares it with what this window
   * holds. Nothing is applied automatically unless the window has no bookmarks at
   * all — otherwise the caller decides (Export / Import / ignore). Never creates
   * the file; only `generateBookmarksFile` does that.
   */
  async reconcileOnStartup(): Promise<StartupFileState> {
    const file = bookmarksFileUri();
    this.persistUri = file;
    this.lastWrittenText = undefined;

    if (!file) {
      return { status: 'no-file' };
    }

    const onDisk = await this.readFileText();
    if (onDisk === undefined) {
      return { status: 'no-file' };
    }

    const entries = parseEntries(onDisk);
    if (!entries) {
      return { status: 'invalid' };
    }

    const { imported, foreign, owned } = await this.resolveEntries(entries);
    this.foreignEntries = foreign;
    for (const ownedPath of owned) {
      this.knownPaths.add(ownedPath);
    }

    const fileCount = [...imported.values()].reduce((total, list) => total + list.length, 0);
    if (fileCount === 0) {
      return { status: 'invalid' };
    }

    if (this.store.size === 0) {
      // Nothing to lose: adopt the file without asking.
      for (const [key, bookmarks] of imported) {
        this.store.set(key, bookmarks);
      }
      this.lastWrittenText = onDisk;
      this.onDidChangeEmitter.fire();
      setTimeout(() => void this.resolveAll(), 300);
      return { status: 'adopted', count: fileCount };
    }

    if (this.sameAsFile(entries)) {
      this.lastWrittenText = onDisk;
      return { status: 'same' };
    }

    const memoryCount = [...this.store.values()].reduce((total, list) => total + list.length, 0);
    return { status: 'differs', fileCount, memoryCount };
  }

  /** Result of the startup comparison, awaited by the UI layer. */
  checkStartupFile(): Promise<StartupFileState> {
    return this.startupCheck;
  }

  /** Compares the parsed file with the list in memory, ignoring formatting. */
  private sameAsFile(entries: PersistedEntry[]): boolean {
    const canonical = (list: PersistedEntry[]): string =>
      list
        .map((entry) => ({
          path: entry.path,
          bookmarks: entry.bookmarks
            .filter((bookmark) => typeof bookmark.line === 'number')
            .map(
              (bookmark) =>
                `${bookmark.line}:${bookmark.column ?? 0}:${bookmark.label ?? ''}:${
                  bookmark.preview ?? ''
                }:${bookmark.starred ? 1 : 0}`
            )
            .sort(),
        }))
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((entry) => `${entry.path}->${entry.bookmarks.join(',')}`)
        .join('|');

    return canonical(entries) === canonical(this.buildPersistedEntries());
  }

  private async fileExists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  private async readFileText(): Promise<string | undefined> {
    if (!this.persistUri) {
      return undefined;
    }
    try {
      const bytes = await vscode.workspace.fs.readFile(this.persistUri);
      return Buffer.from(bytes).toString('utf8');
    } catch {
      return undefined;
    }
  }

  /**
   * Maps a stored path to a URI. Relative paths are resolved against the fixed
   * base (the folder that contains `.vscode`) — never probed, never searched.
   */
  private resolveEntryPath(entryPath: string): vscode.Uri | undefined {
    const value = entryPath.trim();
    if (!value) {
      return undefined;
    }
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      return vscode.Uri.parse(value);
    }
    if (path.isAbsolute(value)) {
      return vscode.Uri.file(value);
    }
    const file = bookmarksFileUri();
    if (!file) {
      return undefined;
    }
    const segments = value.split(/[\\/]+/).filter(Boolean);
    return vscode.Uri.file(path.resolve(baseDirOf(file), ...segments));
  }

  /**
   * Splits parsed entries into those that belong to this workspace and those
   * that are kept verbatim for other projects.
   */
  private async resolveEntries(
    entries: PersistedEntry[]
  ): Promise<{ imported: Map<string, Bookmark[]>; foreign: PersistedEntry[]; owned: string[] }> {
    const collected = new Map<string, Map<number, Bookmark>>();
    const foreign: PersistedEntry[] = [];
    const owned: string[] = [];

    for (const entry of entries) {
      const uri = this.resolveEntryPath(entry.path);
      if (!uri) {
        foreign.push(entry);
        continue;
      }
      owned.push(entry.path);
      const key = uri.toString();
      let byNumber = collected.get(key);
      if (!byNumber) {
        byNumber = new Map<number, Bookmark>();
        collected.set(key, byNumber);
      }
      for (const raw of entry.bookmarks) {
        const bookmark = fromPersisted(raw);
        if (!bookmark) {
          continue;
        }
        // A file may be listed more than once in the JSON: merge, never drop.
        const existing = byNumber.get(bookmark.line);
        if (!existing) {
          byNumber.set(bookmark.line, bookmark);
        } else if (bookmark.label && !existing.label) {
          existing.label = bookmark.label;
        } else if (bookmark.preview && !existing.preview) {
          existing.preview = bookmark.preview;
        }
      }
    }

    const imported = new Map<string, Bookmark[]>();
    for (const [key, byNumber] of collected) {
      if (byNumber.size > 0) {
        imported.set(key, [...byNumber.values()].sort(byLine));
      }
    }

    return { imported, foreign, owned };
  }



  /**
   * Merges bookmarks read from the file into the current ones. Lines that are
   * bookmarked on both sides keep a single bookmark (the file label wins when
   * it has one), nothing is removed.
   */
  mergeBookmarks(entries: FileBookmarks[]): { added: number; updated: number } {
    let added = 0;
    let updated = 0;

    for (const entry of entries) {
      const key = entry.uri.toString();
      const byLineNumber = new Map<number, Bookmark>();
      for (const bookmark of this.get(key)) {
        byLineNumber.set(bookmark.line, bookmark);
      }

      for (const bookmark of entry.bookmarks) {
        const existing = byLineNumber.get(bookmark.line);
        if (!existing) {
          byLineNumber.set(bookmark.line, normalize(bookmark));
          added++;
          continue;
        }
        if (bookmark.label && bookmark.label !== existing.label) {
          existing.label = bookmark.label;
          updated++;
        } else if (!existing.preview && bookmark.preview) {
          existing.preview = bookmark.preview;
        }
      }

      this.store.set(key, [...byLineNumber.values()].sort(byLine));
    }

    if (added > 0 || updated > 0) {
      this.changed();
    }
    return { added, updated };
  }

  /**
   * Path string used in the JSON file. Relative to the fixed base (the folder that
   * contains `.vscode`); files outside it fall back to their absolute path.
   */
  private entryPathFor(uri: vscode.Uri): string {
    if (uri.scheme !== 'file') {
      return uri.toString();
    }
    const file = bookmarksFileUri();
    if (file) {
      const relative = path.relative(baseDirOf(file), uri.fsPath);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return relative.split(path.sep).join('/');
      }
    }
    return uri.fsPath.split(path.sep).join('/');
  }

  private buildPersistedEntries(): PersistedEntry[] {
    const entries: PersistedEntry[] = [];
    for (const [key, bookmarks] of this.store) {
      if (bookmarks.length === 0) {
        continue;
      }
      const uri = vscode.Uri.parse(key);
      const entryPath = this.entryPathFor(uri);
      entries.push({ path: entryPath, bookmarks: bookmarks.map(toPersisted) });
    }
    return entries.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Exact bytes that belong to the current bookmark list. */
  private buildPayload(): string {
    return `${JSON.stringify({ files: this.buildPersistedEntries() }, null, '\t')}\n`;
  }

  private async writeFile(mode: 'auto' | 'manual'): Promise<boolean> {
    if (this.suppressFileWrite) {
      return true;
    }

    const file = bookmarksFileUri();
    if (!file) {
      return false;
    }
    this.persistUri = file;

    if (mode === 'auto') {
      if (!(await this.fileExists(file))) {
        return false;
      }
    }

    const payload = `${JSON.stringify({ files: this.buildPersistedEntries() }, null, '\t')}\n`;
    if (mode === 'auto' && payload === this.lastWrittenText) {
      return true;
    }
    this.lastWrittenText = payload;

    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(file, '..'));
      await vscode.workspace.fs.writeFile(file, Buffer.from(payload, 'utf8'));
      return true;
    } catch (error) {
      this.lastWrittenText = undefined;
      vscode.window.showWarningMessage(
        `Bookmark Bridge: could not write ${file.fsPath} (${String(error)})`
      );
      return false;
    }
  }

  // --------------------------------------------------- content-based anchoring

  private scheduleResolve(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    if (!this.store.has(key)) {
      return;
    }
    const existing = this.resolveTimers.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    this.resolveTimers.set(
      key,
      setTimeout(() => {
        this.resolveTimers.delete(key);
        this.resolveDocument(document);
      }, 180)
    );
  }

  /**
   * Re-anchors the bookmarks of one document by their stored snippet. Runs
   * debounced after edits — this is what makes bulk rewrites (an AI assistant, a
   * formatter, a whole-file paste) safe: the line number is only a hint, the
   * snippet decides where a bookmark belongs. Bookmarks whose text is gone are
   * flagged `stale` instead of being moved somewhere random.
   */
  private resolveDocument(document: vscode.TextDocument): void {
    const key = document.uri.toString();
    const lineAt = (index: number): string => document.lineAt(index).text;
    this.resolveAgainst(key, document.lineCount, lineAt);
  }

  /**
   * Checks every bookmarked file — from the open document when there is one,
   * otherwise from disk — and fixes line numbers that drifted while the extension
   * was not watching (edits made outside the editor, branch switches, ...).
   */
  async resolveAll(): Promise<void> {
    for (const key of [...this.store.keys()]) {
      const open = (vscode.workspace.textDocuments ?? []).find((d) => d.uri.toString() === key);
      if (open) {
        this.resolveDocument(open);
        continue;
      }
      try {
        const uri = vscode.Uri.parse(key);
        const text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
        const lines = text.split(/\r?\n/);
        this.resolveAgainst(key, lines.length, (index) => lines[index] ?? '');
      } catch {
        // Unreadable file: leave its bookmarks untouched.
      }
    }
  }

  private resolveAgainst(
    key: string,
    lineCount: number,
    lineAt: (index: number) => string
  ): void {
    const bookmarks = this.store.get(key);
    if (!bookmarks || bookmarks.length === 0) {
      return;
    }
    this.lastResolveAt = Date.now();

    const keep = new Set<Bookmark>();

    for (const bookmark of bookmarks) {
      const target = previewNeedle(bookmark.preview ?? '');
      if (!target) {
        keep.add(bookmark);
        continue;
      }
      if (bookmark.line >= lineCount) {
        continue;
      }
      if (lineHoldsPreview(lineAt(bookmark.line), bookmark.preview)) {
        keep.add(bookmark);
        bookmark.touched = undefined;
      }
    }

    const used = new Set<number>();
    for (const bookmark of keep) {
      used.add(bookmark.line);
    }

    let dirty = false;
    let moved = 0;

    for (const bookmark of bookmarks) {
      if (keep.has(bookmark)) {
        if (bookmark.stale) {
          bookmark.stale = undefined;
          dirty = true;
        }
        continue;
      }

      bookmark.touched = undefined;
      const target = previewNeedle(bookmark.preview ?? '');

      // The code slid one line down (Enter at the start of the line, a formatter
      // adding a blank line, an unrecognised change event...). Only the immediate
      // next line is examined, so this can never jump to a distant duplicate.
      if (
        target &&
        bookmark.line < lineCount &&
        normalizeText(lineAt(bookmark.line)) === '' &&
        bookmark.line + 1 < lineCount &&
        !used.has(bookmark.line + 1) &&
        lineHoldsPreview(lineAt(bookmark.line + 1), bookmark.preview)
      ) {
        bookmark.line += 1;
        bookmark.column = 0;
        bookmark.stale = undefined;
        used.add(bookmark.line);
        moved++;
        dirty = true;
        continue;
      }

      // Everything else is only *reported*: bookmarks are never re-anchored to
      // another line that happens to contain the same text. Use "Re-align
      // Bookmarks with Current Code" when you want them moved.
      used.add(bookmark.line);
      if (!bookmark.stale) {
        bookmark.stale = true;
        dirty = true;
      }
    }

    this.lastResolveSummary = {
      at: this.lastResolveAt ?? Date.now(),
      moved,
      stale: bookmarks.filter((b) => b.stale).length,
    };
    if (dirty) {
      this.changed();
    }
  }

  // -------------------------------------------------------- edit tracking

  /**
   * Shifts bookmark line numbers when the document content changes, so the
   * bookmarks keep pointing at the same code.
   */
  private trackEdits(event: vscode.TextDocumentChangeEvent): void {
    if (event.contentChanges.length === 0) {
      return;
    }
    const key = event.document.uri.toString();
    const bookmarks = this.store.get(key);
    if (!bookmarks || bookmarks.length === 0) {
      return;
    }

    const linesBefore = bookmarks.map((bookmark) => bookmark.line).join(',');

    // Apply from the bottom of the document upwards so the line numbers of the
    // remaining (not yet handled) bookmarks are still valid.
    const changes = [...event.contentChanges].sort(
      (a, b) =>
        b.range.start.line - a.range.start.line ||
        b.range.start.character - a.range.start.character
    );

    this.lastEdit = changes
      .slice(0, 3)
      .map((change) => {
        const from = `${change.range.start.line + 1}:${change.range.start.character}`;
        const to = `${change.range.end.line + 1}:${change.range.end.character}`;
        const text = change.text === '' ? '""' : JSON.stringify(change.text.slice(0, 12));
        return `(${from}-${to}) ${text}`;
      })
      .join(' | ');

    let current = bookmarks;
    for (const change of changes) {
      const startLine = change.range.start.line;
      const endLine = change.range.end.line;
      const insertedLines = countLines(change.text) - 1;
      const delta = insertedLines - (endLine - startLine);
      const next: Bookmark[] = [];

      for (const bookmark of current) {
        if (bookmark.line < startLine) {
          next.push(bookmark);
        } else if (bookmark.line > endLine) {
          next.push({ ...bookmark, line: bookmark.line + delta });
        } else {
          const limit = Math.max(0, event.document.lineCount - 1);
          // Pure insertion (no text removed): plain line arithmetic, no matching.
          // Text inserted before the bookmark slides down and takes it along.
          const pureInsert =
            startLine === endLine &&
            change.range.start.character === change.range.end.character &&
            change.text.length > 0;

          // A change spanning several lines merges the tail of `endLine` up into
          // `startLine` (plus whatever was inserted). That covers undoing an
          // inserted line, joining two lines and deleting a block: the bookmark
          // still belongs to that tail and has to move with it.
          const mergedUp = endLine > startLine && bookmark.line === endLine;

          // Line breaks added before the actual code push it down, whether the
          // editor reports that as a zero-length insertion ("\n") or as a same-line
          // rewrite containing a line break. "Before the code" means: the caret
          // sits on the indentation (only whitespace in front of it) — pressing
          // Enter after the indent moves the code just like pressing it at
          // column 0, even when the stored column is 0.
          const lineText =
            bookmark.line < event.document.lineCount
              ? event.document.lineAt(bookmark.line).text
              : '';
          const onlyIndentBeforeCaret =
            lineText.slice(0, Math.min(change.range.start.character, lineText.length)).trim() === '';

          const addsLinesAtColumn =
            insertedLines > 0 &&
            change.range.start.line === bookmark.line &&
            (change.range.start.character <= bookmark.column || onlyIndentBeforeCaret);

          if (mergedUp) {
            next.push({
              ...bookmark,
              line: Math.max(0, Math.min(startLine + insertedLines, limit)),
            });
          } else if (addsLinesAtColumn) {
            next.push({ ...bookmark, line: Math.min(bookmark.line + insertedLines, limit) });
          } else if (pureInsert) {
            next.push(bookmark);
          } else {
            // The bookmarked text itself was edited or replaced. Never search for
            // the same text elsewhere — with duplicate lines that silently moves
            // the bookmark to the wrong place. Keep it here and let the
            // verification pass flag it as stale.
            next.push({ ...bookmark, line: Math.min(bookmark.line, limit), touched: true });
          }
        }
      }
      current = next;
      if (current.length === 0) {
        break;
      }
    }

    const sorted = current.sort(byLine);
    this.recentEdits.unshift(
      `doc ${event.document.lineCount}L | ${this.lastEdit} | lines ${linesBefore} => ${sorted
        .map((bookmark) => bookmark.line)
        .join(',')}`
    );
    if (this.recentEdits.length > 10) {
      this.recentEdits.length = 10;
    }

    if (!sameBookmarks(bookmarks, sorted)) {
      if (sorted.length === 0) {
        this.store.delete(key);
      } else {
        this.store.set(key, sorted);
      }
      // Only a real change of the bookmark list reaches the file.
      this.changed();
    }

    // Line arithmetic alone cannot survive a bulk rewrite, so verify the result
    // against the text a moment later.
    this.scheduleResolve(event.document);
  }

  private trackRenames(event: vscode.FileRenameEvent): void {
    let changed = false;
    for (const file of event.files) {
      const oldKey = file.oldUri.toString();
      const newKey = file.newUri.toString();
      const bookmarks = this.store.get(oldKey);
      if (!bookmarks || bookmarks.length === 0) {
        continue;
      }
      this.store.delete(oldKey);
      this.store.set(newKey, bookmarks);
      changed = true;
    }
    if (changed) {
      this.changed();
    }
  }

  dispose(): void {
    for (const timer of this.resolveTimers.values()) {
      clearTimeout(timer);
    }
    this.resolveTimers.clear();
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = undefined;
      void this.saveNow();
    }
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.onDidChangeEmitter.dispose();
  }
}

function countLines(text: string): number {
  if (!text) {
    return 1;
  }
  return text.split(/\r\n|\r|\n/).length;
}
