import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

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
const DEFAULT_PERSIST_FILE = '${workspaceFolder}/.vscode/bookmarks.json';

export function makePreview(text: string): string | undefined {
  const trimmed = text.trim();
  if (!trimmed) {
    return undefined;
  }
  return trimmed.length > MAX_PREVIEW_LENGTH ? `${trimmed.slice(0, MAX_PREVIEW_LENGTH)}\u2026` : trimmed;
}

const byLine = (a: Bookmark, b: Bookmark): number => a.line - b.line;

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
  let bestScore = 0;
  let bestDistance = Number.POSITIVE_INFINITY;

  for (let index = 0; index < lineCount; index++) {
    const text = normalizeText(lineAt(index));
    const score = lineMatchScore(text, target);
    if (score === 0) {
      continue;
    }
    const distance = Math.abs(index - prefer);
    if (score > bestScore || (score === bestScore && distance < bestDistance)) {
      bestScore = score;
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

/** Resolves `~` and `${workspaceFolder}` and turns the value into a file URI. */
function resolvePersistUri(raw: string | undefined): vscode.Uri | undefined {
  let value = (raw ?? '').trim();
  if (!value) {
    return undefined;
  }
  if (value === '~' || value.startsWith('~/') || value.startsWith('~\\')) {
    value = path.join(os.homedir(), value.slice(1));
  }
  if (value.includes('${workspaceFolder}')) {
    const folder = vscode.workspace.workspaceFolders?.[0];
    if (!folder) {
      return undefined;
    }
    value = value.split('${workspaceFolder}').join(folder.uri.fsPath);
  }
  return vscode.Uri.file(path.resolve(value));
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
  private reloadTimer: ReturnType<typeof setTimeout> | undefined;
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
  private watcher: vscode.FileSystemWatcher | undefined;
  private lastWrittenText: string | undefined;
  private lastBackupAt = 0;

  readonly onDidChange = this.onDidChangeEmitter.event;

  constructor(private readonly context: vscode.ExtensionContext) {
    this.loadWorkspaceState();
    this.disposables.push(
      vscode.workspace.onDidChangeTextDocument((e) => this.trackEdits(e)),
      vscode.workspace.onDidSaveTextDocument((document) => this.resolveDocument(document)),
      vscode.workspace.onDidRenameFiles((e) => this.trackRenames(e)),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.configureFilePersistence(true)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (
          e.affectsConfiguration('codeBookmarks.persistToFile') ||
          e.affectsConfiguration('codeBookmarks.persistenceFile')
        ) {
          void this.configureFilePersistence(true);
        }
      })
    );
    void this.configureFilePersistence(true);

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

  /** Absolute path of the JSON file, or `undefined` when file persistence is off. */
  getPersistenceUri(): vscode.Uri | undefined {
    return this.persistUri;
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
    await this.writeFile();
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
        const score = lineMatchScore(normalizeText(lines[bookmark.line] ?? ''), target);
        if (score >= 0.9) {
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
      const score = target ? lineMatchScore(normalizeText(actual), target) : -1;
      const found = target
        ? findPreviewLine(lineCount, lineAt, bookmark.preview ?? '', bookmark.line)
        : undefined;
      rows.push(
        [
          `line ${bookmark.line + 1}`,
          `preview "${bookmark.preview ?? ''}"`,
          `actual "${actual}"`,
          `score ${score.toFixed(2)}`,
          `match ${found === undefined ? 'none' : String(found + 1)}`,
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

  private async configureFilePersistence(reload: boolean): Promise<void> {
    this.disposeWatcher();

    const config = vscode.workspace.getConfiguration('codeBookmarks');
    const enabled = config.get<boolean>('persistToFile', true);
    const configured = config.get<string>('persistenceFile', DEFAULT_PERSIST_FILE);
    let target = enabled ? resolvePersistUri(configured) : undefined;

    // Opening a parent folder (e.g. the Desktop instead of the project) used to
    // create an empty bookmarks file up there and hide the real one below it.
    // Look one level down first and adopt what is already there.
    if (target && configured === DEFAULT_PERSIST_FILE && !(await this.fileExists(target))) {
      const found = await this.findNestedBookmarksFiles(target);
      if (found.length === 1) {
        target = found[0];
        vscode.window.showInformationMessage(
          `Bookmark Bridge: using the existing bookmarks file at ${vscode.workspace.asRelativePath(
            target,
            false
          )} instead of creating a new one.`
        );
      } else if (found.length > 1) {
        vscode.window.showInformationMessage(
          `Bookmark Bridge: found ${found.length} bookmarks files in sub folders (${found
            .map((uri) => vscode.workspace.asRelativePath(uri, false))
            .slice(0, 3)
            .join(', ')}…). Open the project folder itself so the right one is used.`
        );
      }
    }

    this.persistUri = target;

    if (!this.persistUri) {
      this.foreignEntries = [];
      this.lastWrittenText = undefined;
      return;
    }

    const directory = vscode.Uri.joinPath(this.persistUri, '..');
    try {
      await vscode.workspace.fs.createDirectory(directory);
    } catch {
      // The write below reports a meaningful error if the folder is unusable.
    }

    try {
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(directory, path.basename(this.persistUri.fsPath))
      );
      watcher.onDidChange(() => this.scheduleFileReload());
      watcher.onDidCreate(() => this.scheduleFileReload());
      this.watcher = watcher;
    } catch {
      // Watching is a convenience only.
    }

    if (reload) {
      await this.loadFromFile();
    } else {
      await this.writeFile(true);
    }
  }

  private async fileExists(uri: vscode.Uri): Promise<boolean> {
    try {
      await vscode.workspace.fs.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Bookmark files of the projects below the given workspace file.
   *
   * Searches level by level (`<workspace>/<a>/.vscode/bookmarks.json`, then
   * `<workspace>/<a>/<b>/.vscode/bookmarks.json`) and stops at the first level
   * that has any hit, so a project opened through its grandparent folder still
   * finds its file. The number of scanned folders is capped to keep startup fast.
   */
  private async findNestedBookmarksFiles(
    target: vscode.Uri,
    maxDepth = 2,
    maxFolders = 200
  ): Promise<vscode.Uri[]> {
    const folder = (vscode.workspace.workspaceFolders ?? []).find((candidate) =>
      target.fsPath.startsWith(candidate.uri.fsPath)
    );
    if (!folder) {
      return [];
    }

    let frontier: vscode.Uri[] = [folder.uri];
    let scanned = 0;

    for (let depth = 0; depth < maxDepth; depth++) {
      const found: vscode.Uri[] = [];
      const next: vscode.Uri[] = [];

      for (const directory of frontier) {
        if (scanned >= maxFolders) {
          break;
        }
        scanned++;

        let entries: [string, vscode.FileType][];
        try {
          entries = await vscode.workspace.fs.readDirectory(directory);
        } catch {
          continue;
        }

        for (const [name, type] of entries) {
          if (type !== vscode.FileType.Directory) {
            continue;
          }
          if (name.startsWith('.') || name === 'node_modules' || name === 'out' || name === 'dist') {
            continue;
          }
          const child = vscode.Uri.joinPath(directory, name);
          const candidate = vscode.Uri.joinPath(child, '.vscode', 'bookmarks.json');
          try {
            const stat = await vscode.workspace.fs.stat(candidate);
            if (stat.size > 2) {
              found.push(candidate);
            }
          } catch {
            // No bookmarks file in that sub folder.
          }
          next.push(child);
        }
      }

      if (found.length > 0) {
        return found;
      }
      frontier = next.slice(0, maxFolders);
      if (frontier.length === 0) {
        break;
      }
    }

    return [];
  }

  private disposeWatcher(): void {
    this.watcher?.dispose();
    this.watcher = undefined;
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = undefined;
    }
  }

  private scheduleFileReload(): void {
    if (!this.persistUri) {
      return;
    }
    if (this.reloadTimer) {
      clearTimeout(this.reloadTimer);
    }
    this.reloadTimer = setTimeout(() => {
      this.reloadTimer = undefined;
      void this.loadFromFile();
    }, 300);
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

  /** Loads the JSON file, taking it as the source of truth for this workspace. */
  private async loadFromFile(): Promise<void> {
    if (!this.persistUri) {
      return;
    }

    const text = await this.readFileText();
    if (text === undefined) {
      // No file yet (first run): seed it with what we already have.
      await this.writeFile(true);
      return;
    }
    if (text === this.lastWrittenText) {
      return;
    }

    const entries = parseEntries(text);
    if (!entries) {
      await this.writeFile(true);
      return;
    }

    const { imported, foreign, owned } = await this.resolveEntries(entries);
    this.foreignEntries = foreign;
    for (const ownedPath of owned) {
      this.knownPaths.add(ownedPath);
    }

    if (imported.size === 0 && this.store.size > 0) {
      // Nothing usable in the file but we do have bookmarks in memory: keep them
      // and write them out instead of wiping the user's bookmarks.
      await this.writeFile(true);
      return;
    }

    this.store.clear();
    for (const [key, bookmarks] of imported) {
      this.store.set(key, bookmarks);
    }
    this.lastWrittenText = text;
    this.onDidChangeEmitter.fire();

    // The file just replaced whatever was in memory, so the freshly loaded line
    // numbers have to be verified against the code before the user trusts them.
    setTimeout(() => void this.resolveAll(), 300);
  }

  /**
   * Maps a persisted path to a URI: absolute paths and `file://` URIs are used
   * as is, relative paths only when they exist inside a workspace folder (so a
   * shared file with bookmarks of other projects is not imported here).
   */
  private async resolveEntryPath(entryPath: string): Promise<vscode.Uri | undefined> {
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
    const segments = value.split(/[\\/]+/).filter(Boolean);
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const candidate = vscode.Uri.joinPath(folder.uri, ...segments);
      try {
        await vscode.workspace.fs.stat(candidate);
        return candidate;
      } catch {
        // Not in this workspace folder.
      }
    }
    return undefined;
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
      const uri = await this.resolveEntryPath(entry.path);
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

  /** Reads the JSON file and returns only the bookmarks of this workspace. */
  async readBookmarksFromFile(): Promise<FileBookmarks[] | undefined> {
    if (!this.persistUri) {
      return undefined;
    }
    return this.readBookmarksFromUri(this.persistUri);
  }

  /** Reads bookmarks of this workspace from any JSON file on disk. */
  async readBookmarksFromUri(uri: vscode.Uri): Promise<FileBookmarks[] | undefined> {
    let text: string;
    try {
      text = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    } catch {
      return undefined;
    }
    const entries = parseEntries(text);
    if (!entries) {
      return undefined;
    }
    const { imported } = await this.resolveEntries(entries);
    return [...imported.entries()].map(([key, bookmarks]) => ({
      uri: vscode.Uri.parse(key),
      bookmarks,
    }));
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

  /** Path string used in the JSON file for one of our bookmarked files. */
  private entryPathFor(uri: vscode.Uri): string {
    if (uri.scheme !== 'file') {
      return uri.toString();
    }
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') {
        continue;
      }
      const relative = path.relative(folder.uri.fsPath, uri.fsPath);
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
        return relative.split(path.sep).join('/');
      }
    }
    return uri.fsPath;
  }

  private buildPersistedEntries(): PersistedEntry[] {
    const byPath = new Map<string, PersistedEntry>();
    for (const entry of this.foreignEntries) {
      byPath.set(entry.path, entry);
    }
    for (const [key, bookmarks] of this.store) {
      if (bookmarks.length === 0) {
        continue;
      }
      const uri = vscode.Uri.parse(key);
      byPath.set(this.entryPathFor(uri), {
        path: this.entryPathFor(uri),
        bookmarks: bookmarks.map(toPersisted),
      });
    }
    return [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Picks up entries written by other windows before overwriting the file. */
  private async syncForeignFromDisk(): Promise<void> {
    const text = await this.readFileText();
    if (text === undefined) {
      return;
    }
    const entries = parseEntries(text);
    if (!entries) {
      return;
    }
    // Everything we write in this run is "ours" from now on, even if its last
    // bookmark disappears later.
    for (const key of this.store.keys()) {
      this.knownPaths.add(this.entryPathFor(vscode.Uri.parse(key)));
    }
    const foreign: PersistedEntry[] = [];
    for (const entry of entries) {
      if (!this.knownPaths.has(entry.path)) {
        foreign.push(entry);
      }
    }
    this.foreignEntries = foreign;
  }

  private async writeFile(force = false): Promise<void> {
    if (!this.persistUri) {
      return;
    }

    await this.syncForeignFromDisk();

    const payload = `${JSON.stringify({ files: this.buildPersistedEntries() }, null, '\t')}\n`;
    if (!force && payload === this.lastWrittenText) {
      return;
    }
    this.lastWrittenText = payload;
    await this.backupBeforeWrite();

    try {
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(this.persistUri, '..'));
      await vscode.workspace.fs.writeFile(this.persistUri, Buffer.from(payload, 'utf8'));
    } catch (error) {
      this.lastWrittenText = undefined;
      vscode.window.showWarningMessage(
        `Bookmark Bridge: could not write ${this.persistUri.fsPath} (${String(error)})`
      );
    }
  }

  /**
   * Keeps timestamped copies of the JSON file (at most one every five minutes,
   * newest 20 kept) so an accidental mass-deletion can be rolled back by hand.
   */
  private async backupBeforeWrite(): Promise<void> {
    if (!this.persistUri) {
      return;
    }
    const now = Date.now();
    if (now - this.lastBackupAt < 5 * 60 * 1000) {
      return;
    }
    try {
      await vscode.workspace.fs.stat(this.persistUri);
    } catch {
      return;
    }
    this.lastBackupAt = now;

    const dir = vscode.Uri.joinPath(this.persistUri, '..', 'bookmarks-backups');
    const stamp = new Date(now)
      .toISOString()
      .replace('T', '_')
      .replace(/[:.]/g, '-')
      .replace('Z', '');
    try {
      await vscode.workspace.fs.createDirectory(dir);
      await vscode.workspace.fs.copy(this.persistUri, vscode.Uri.joinPath(dir, `bookmarks_${stamp}.json`), {
        overwrite: true,
      });
      await this.pruneBackups(dir);
    } catch {
      // Backups are best effort and must never block saving.
    }
  }

  private async pruneBackups(dir: vscode.Uri): Promise<void> {
    try {
      const entries = await vscode.workspace.fs.readDirectory(dir);
      const files = entries
        .filter(([name, type]) => type === vscode.FileType.File && name.endsWith('.json'))
        .map(([name]) => name)
        .sort();
      for (let index = 0; index < files.length - 20; index++) {
        try {
          await vscode.workspace.fs.delete(vscode.Uri.joinPath(dir, files[index]));
        } catch {
          // Ignore single failures.
        }
      }
    } catch {
      // Ignore listing failures.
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
      }, 500)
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
      const open = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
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
    const used = new Set<number>();

    for (const bookmark of bookmarks) {
      const target = previewNeedle(bookmark.preview ?? '');
      if (!target) {
        keep.add(bookmark);
        used.add(bookmark.line);
        continue;
      }
      if (bookmark.line >= lineCount) {
        continue;
      }
      if (lineMatchScore(normalizeText(lineAt(bookmark.line)), target) >= 0.9) {
        keep.add(bookmark);
        used.add(bookmark.line);
      }
    }

    let dirty = false;
    let moved = false;

    for (const bookmark of bookmarks) {
      if (keep.has(bookmark)) {
        if (bookmark.stale) {
          bookmark.stale = undefined;
          dirty = true;
        }
        continue;
      }

      const found = findPreviewLine(lineCount, lineAt, bookmark.preview ?? '', bookmark.line);
      if (found !== undefined && !used.has(found)) {
        used.add(found);
        if (bookmark.line !== found) {
          bookmark.line = found;
          bookmark.column = 0;
          moved = true;
        }
        if (bookmark.stale) {
          bookmark.stale = undefined;
          dirty = true;
        }
      } else {
        used.add(bookmark.line);
        if (!bookmark.stale) {
          bookmark.stale = true;
          dirty = true;
        }
      }
    }

    if (moved) {
      this.store.set(key, bookmarks.sort(byLine));
    }
    this.lastResolveSummary = {
      at: this.lastResolveAt ?? Date.now(),
      moved: moved ? 1 : 0,
      stale: bookmarks.filter((b) => b.stale).length,
    };
    if (moved || dirty) {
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

    // Apply from the bottom of the document upwards so the line numbers of the
    // remaining (not yet handled) bookmarks are still valid.
    const changes = [...event.contentChanges].sort(
      (a, b) =>
        b.range.start.line - a.range.start.line ||
        b.range.start.character - a.range.start.character
    );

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
          // Bookmark inside a replaced block. Large rewrites (an AI assistant
          // generating code, a formatter, a paste) would otherwise silently
          // delete every bookmark in the block, so keep it and re-anchor it to
          // the same text when that text still exists.
          const limit = Math.max(0, event.document.lineCount - 1);
          const found = bookmark.preview
            ? findPreviewLine(
                event.document.lineCount,
                (index) => event.document.lineAt(index).text,
                bookmark.preview,
                Math.min(startLine, limit)
              )
            : undefined;
          next.push({ ...bookmark, line: Math.min(found ?? startLine, limit) });
        }
      }
      current = next;
      if (current.length === 0) {
        break;
      }
    }

    if (current.length === 0) {
      this.store.delete(key);
    } else {
      this.store.set(key, current.sort(byLine));
    }
    this.changed();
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
    this.disposeWatcher();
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
