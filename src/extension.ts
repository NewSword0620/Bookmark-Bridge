import * as path from 'path';
import * as vscode from 'vscode';
import { Bookmark, BookmarkManager, makePreview } from './bookmarkManager';
import { BookmarkNode, BookmarksTreeProvider, FileNode, TreeNode, ViewMode } from './bookmarksTree';
import {
  BookmarkDecorations,
  LABEL_DISPLAY_CYCLE,
  LABEL_DISPLAY_DESCRIPTION,
  LABEL_DISPLAY_PICKER,
  LABEL_DISPLAY_SHORT,
  LabelDisplay,
} from './decorations';

let manager: BookmarkManager;
let provider: BookmarksTreeProvider;
let treeView: vscode.TreeView<TreeNode>;

function config(): vscode.WorkspaceConfiguration {
  return vscode.workspace.getConfiguration('codeBookmarks');
}

export function activate(context: vscode.ExtensionContext): void {
  manager = new BookmarkManager(context);
  const storedViewMode = context.globalState.get<ViewMode>('codeBookmarks.viewMode', 'grouped');
  provider = new BookmarksTreeProvider(manager, storedViewMode);
  const decorations = new BookmarkDecorations(context, manager);

  treeView = vscode.window.createTreeView('codeBookmarks.view', {
    treeDataProvider: provider,
    // Custom expand/collapse buttons instead of the built-in one, so the pair
    // can sit next to each other in the title bar.
    showCollapseAll: false,
  });

  // The expand/collapse button is a single button whose icon follows this key.
  void vscode.commands.executeCommand('setContext', 'codeBookmarks.treeExpanded', true);
  // The grouping button follows the current view mode.
  void vscode.commands.executeCommand(
    'setContext',
    'codeBookmarks.viewGrouped',
    storedViewMode === 'grouped'
  );

  // If the JSON file and this window disagree, the user picks which one wins.
  void reportStartupFileState();

  // Track which groups the user collapsed, so the silent "follow the cursor"
  // reveal can highlight a collapsed file instead of forcing it open.
  context.subscriptions.push(
    treeView.onDidExpandElement((e) => {
      const key = provider.groupKey(e.element);
      if (key) {
        provider.setGroupExpanded(key, true);
        reapplySyncSelection(treeView, key);
      }
    }),
    treeView.onDidCollapseElement((e) => {
      const key = provider.groupKey(e.element);
      if (key) {
        provider.setGroupExpanded(key, false);
        reapplySyncSelection(treeView, key);
      }
    }),
    // Re-sync the highlight when the view is shown again.
    treeView.onDidChangeVisibility((e) => {
      if (!e.visible || !config().get<boolean>('autoRevealInTree', true)) {
        return;
      }
      const editor = vscode.window.activeTextEditor;
      const line = editor?.selection.active.line;
      if (!editor || line === undefined) {
        return;
      }
      const uri = editor.document.uri.toString();
      if (!manager.has(uri, line)) {
        return;
      }
      void provider.selectBookmark(treeView, uri, line);
    })
  );

  // Always-visible indicator of the current label mode: the view button cycles
  // through four modes, so the mode itself has to be visible somewhere.
  const labelIndicator = vscode.window.createStatusBarItem(
    'codeBookmarks.labelDisplay',
    vscode.StatusBarAlignment.Right,
    100
  );
  const updateLabelIndicator = (mode: LabelDisplay): void => {
    labelIndicator.text = `$(bookmark) Labels: ${LABEL_DISPLAY_SHORT[mode]}`;
    labelIndicator.tooltip = new vscode.MarkdownString(
      `**Bookmark Bridge** — label display: **${LABEL_DISPLAY_SHORT[mode]}**\n\n` +
        'Click to choose another mode'
    );
    labelIndicator.command = 'codeBookmarks.toggleLabelDisplay';
    labelIndicator.show();
  };
  updateLabelIndicator(decorations.getLabelDisplay());
  context.subscriptions.push(labelIndicator, decorations.onDidChangeLabelDisplay(updateLabelIndicator));

  context.subscriptions.push(
    manager,
    provider,
    treeView,
    decorations,
    vscode.commands.registerCommand('codeBookmarks.toggle', () => toggleBookmark(false)),
    vscode.commands.registerCommand('codeBookmarks.add', () => addBookmarkAtCursor()),
    vscode.commands.registerCommand('codeBookmarks.toggleLabeled', () => toggleBookmark(true)),
    vscode.commands.registerCommand('codeBookmarks.next', () => jumpToAdjacentBookmark(true)),
    vscode.commands.registerCommand('codeBookmarks.prev', () => jumpToAdjacentBookmark(false)),
    vscode.commands.registerCommand('codeBookmarks.list', () => listBookmarks(false)),
    vscode.commands.registerCommand('codeBookmarks.listFromAllFiles', () => listBookmarks(true)),
    vscode.commands.registerCommand('codeBookmarks.clear', () => clearBookmarks(false)),
    vscode.commands.registerCommand('codeBookmarks.clearFromAllFiles', () => clearBookmarks(true)),
    vscode.commands.registerCommand('codeBookmarks.groupByFile', () => setViewMode('grouped', context)),
    vscode.commands.registerCommand('codeBookmarks.flatList', () => setViewMode('flat', context)),
    vscode.commands.registerCommand('codeBookmarks.expandAll', () => setTreeExpanded(true)),
    vscode.commands.registerCommand('codeBookmarks.collapseAll', () => setTreeExpanded(false)),
    vscode.commands.registerCommand('codeBookmarks.revealInTree', () => revealCurrentLineInTree(false)),
    vscode.commands.registerCommand('codeBookmarks.toggleLabelDisplay', () => selectLabelDisplay(decorations)),
    vscode.commands.registerCommand('codeBookmarks.generateBookmarksFile', () =>
      generateBookmarksFile()
    ),
    vscode.commands.registerCommand('codeBookmarks.importBookmarksFile', () => importBookmarksFile()),
    vscode.commands.registerCommand('codeBookmarks.diagnostics', () => showDiagnostics(context)),
    vscode.commands.registerCommand('codeBookmarks.moveBookmarkToCursor', () => moveBookmarkToCursor()),
    vscode.commands.registerCommand('codeBookmarks.moveBookmarkHere', (node?: BookmarkNode) =>
      moveBookmarkHere(node)
    ),
    vscode.commands.registerCommand('codeBookmarks.refreshPreviews', async () => {
      const result = await manager.refreshPreviews();
      if (result.checked === 0) {
        vscode.window.showInformationMessage('Bookmark Bridge: there are no bookmarks to update.');
        return;
      }
      vscode.window.showInformationMessage(
        `Bookmark Bridge: snippet updated for ${result.updated} bookmark(s), cleared for ${result.cleared}.`
      );
    }),
    vscode.commands.registerCommand('codeBookmarks.realignBookmarks', async () => {
      const result = await manager.realignWithFiles();
      if (result.checked === 0) {
        vscode.window.showInformationMessage('Bookmark Bridge: there are no bookmarks to re-align.');
        return;
      }
      vscode.window.showInformationMessage(
        `Bookmark Bridge: moved ${result.moved} bookmark(s); ${result.unmatched} could not be matched to their code.`
      );
    }),
    vscode.commands.registerCommand('codeBookmarks.revealNearestInTree', () => revealCurrentLineInTree(true)),
    vscode.commands.registerCommand('codeBookmarks._openBookmark', (node?: BookmarkNode) => {
      if (!node) {
        return;
      }
      return openBookmark(node.uri, node.line, node.column);
    }),
    vscode.commands.registerCommand('codeBookmarks.editLabel', (node?: BookmarkNode) => {
      if (node) {
        return editLabel(node);
      }
      return undefined;
    }),
    vscode.commands.registerCommand('codeBookmarks.toggleStar', (node?: BookmarkNode) => {
      if (node) {
        const starred = manager.toggleStar(node.uri.toString(), node.line);
        status(
          starred
            ? `Starred bookmark (line ${node.line + 1})`
            : `Star removed (line ${node.line + 1})`
        );
      }
    }),
    vscode.commands.registerCommand('codeBookmarks.clearLabel', (node?: BookmarkNode) => {
      if (node) {
        manager.setLabel(node.uri.toString(), node.line, undefined);
        status(`Label cleared (line ${node.line + 1})`);
      }
    }),
    vscode.commands.registerCommand('codeBookmarks.removeBookmark', (node?: BookmarkNode) => {
      if (node) {
        manager.remove(node.uri.toString(), node.line);
        status(`Bookmark removed (line ${node.line + 1})`);
      }
    }),
    vscode.commands.registerCommand('codeBookmarks.removeFileBookmarks', (node?: FileNode) => {
      if (node) {
        manager.removeFile(node.uri.toString());
        status(`Bookmarks removed from ${vscode.workspace.asRelativePath(node.uri, false)}`);
      }
    }),
    // Auto reveal: cursor moves onto a bookmarked line while the view is
    // visible -> select that bookmark in the tree without stealing the focus.
    vscode.window.onDidChangeTextEditorSelection((e) => {
      if (!config().get<boolean>('autoRevealInTree', true)) {
        return;
      }
      if (e.textEditor !== vscode.window.activeTextEditor) {
        return;
      }
      const uri = e.textEditor.document.uri.toString();
      const line = e.selections[0]?.active.line;

      if (line === undefined || !manager.has(uri, line)) {
        // The cursor left every bookmark: drop the highlight again.
        provider.clearSyncedSelection();
        return;
      }
      if (!treeView.visible) {
        return;
      }
      void provider.selectBookmark(treeView, uri, line);
    })
  );
}

export async function deactivate(): Promise<void> {
  // Flush the pending (debounced) save before the extension goes away.
  await manager?.saveNow();
}

/**
 * Expands or collapses every group and flips the icon of the single title bar
 * button (the button shows "collapse" while the tree is expanded).
 */
/**
 * Expanding or collapsing a file group changes what the sync can point at (bookmark
 * row vs. file row). Re-apply it, since the cursor may not have moved at all.
 */
function reapplySyncSelection(treeView: vscode.TreeView<TreeNode>, key: string): void {
  const synced = provider.getSyncedSelection();
  if (synced && synced.uri === key) {
    void provider.selectBookmark(treeView, synced.uri, synced.line, true);
  }
}

/** Switches the view between file groups (with a Starred group) and a flat list. */
async function setViewMode(mode: ViewMode, context: vscode.ExtensionContext): Promise<void> {
  provider.setViewMode(mode);
  await context.globalState.update('codeBookmarks.viewMode', mode);
  await vscode.commands.executeCommand('setContext', 'codeBookmarks.viewGrouped', mode === 'grouped');
  status(mode === 'grouped' ? 'Bookmarks grouped by file' : 'Bookmarks in a flat list');
}

async function setTreeExpanded(expanded: boolean): Promise<void> {
  provider.setAllExpanded(expanded);
  await vscode.commands.executeCommand('setContext', 'codeBookmarks.treeExpanded', expanded);
}

// --------------------------------------------------------------- helpers

function status(message: string): void {
  vscode.window.setStatusBarMessage(`$(bookmark) ${message}`, 2000);
}

function bookmarkFromEditor(editor: vscode.TextEditor, line: number, column: number): Bookmark {
  const text = line < editor.document.lineCount ? editor.document.lineAt(line).text : '';
  return { line, column, preview: makePreview(text) };
}

function relativePath(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false);
}

// ------------------------------------------------------------- bookmarking

/** Adds a bookmark without ever removing one (the "+" action of the view). */
function addBookmarkAtCursor(): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Open a file before adding a bookmark.');
    return;
  }

  const uri = editor.document.uri.toString();
  const columns = new Map<number, number>();
  for (const selection of editor.selections) {
    if (!columns.has(selection.active.line)) {
      columns.set(selection.active.line, selection.active.character);
    }
  }
  const lines = [...columns.keys()].sort((a, b) => a - b);

  let added = 0;
  for (const line of lines) {
    if (manager.has(uri, line)) {
      continue;
    }
    manager.add(uri, bookmarkFromEditor(editor, line, columns.get(line) ?? 0));
    added++;
  }

  if (added === 0) {
    status(`Line ${lines[0] + 1} is already bookmarked`);
  } else {
    status(added === 1 ? `Bookmark added (line ${lines[0] + 1})` : `${added} bookmarks added`);
  }
}

async function toggleBookmark(labeled: boolean): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Open a file before adding a bookmark.');
    return;
  }

  const uri = editor.document.uri.toString();
  const columns = new Map<number, number>();
  for (const selection of editor.selections) {
    if (!columns.has(selection.active.line)) {
      columns.set(selection.active.line, selection.active.character);
    }
  }
  const lines = [...columns.keys()].sort((a, b) => a - b);

  if (!labeled) {
    const allMarked = lines.every((line) => manager.has(uri, line));
    if (allMarked) {
      for (const line of lines) {
        manager.remove(uri, line);
      }
      status(`Removed ${lines.length} bookmark(s)`);
      return;
    }
    let added = 0;
    for (const line of lines) {
      if (manager.has(uri, line)) {
        continue;
      }
      manager.add(uri, bookmarkFromEditor(editor, line, columns.get(line) ?? 0));
      added++;
    }
    status(added === 1 ? `Bookmark added (line ${lines[0] + 1})` : `${added} bookmarks added`);
    return;
  }

  const currentLabel = manager.find(uri, lines[0])?.label ?? '';
  const input = await vscode.window.showInputBox({
    title: 'Bookmark Label',
    prompt: 'Type a label. Leave it empty to remove the bookmark.',
    value: currentLabel,
    placeHolder: 'e.g. refactor this, TODO, entry point',
  });
  if (input === undefined) {
    return;
  }

  const label = input.trim();
  for (const line of lines) {
    const existing = manager.find(uri, line);
    if (existing) {
      if (label) {
        manager.setLabel(uri, line, label);
      } else {
        manager.remove(uri, line);
      }
    } else if (label) {
      manager.add(uri, { ...bookmarkFromEditor(editor, line, columns.get(line) ?? 0), label });
    }
  }
  status(label ? `Bookmark labeled "${label}"` : 'Bookmark removed');
}

interface LabelDisplayPick extends vscode.QuickPickItem {
  mode: LabelDisplay;
}

/** Dropdown-style picker for the editor label mode, marking the active one. */
async function selectLabelDisplay(decorations: BookmarkDecorations): Promise<void> {
  const current = decorations.getLabelDisplay();
  const items: LabelDisplayPick[] = LABEL_DISPLAY_CYCLE.map((mode) => ({
    label: LABEL_DISPLAY_PICKER[mode].title,
    description: mode === current ? 'current' : undefined,
    detail: LABEL_DISPLAY_PICKER[mode].detail,
    iconPath: new vscode.ThemeIcon(LABEL_DISPLAY_PICKER[mode].icon),
    mode,
  }));

  const picked = await vscode.window.showQuickPick(items, {
    title: 'Bookmark Label Display',
    placeHolder: `Current: ${LABEL_DISPLAY_SHORT[current]}`,
  });
  if (!picked) {
    return;
  }

  await decorations.setLabelDisplay(picked.mode);
  status(LABEL_DISPLAY_DESCRIPTION[picked.mode]);
}

/**
 * Startup: when the bookmarks file and the list in this window differ, ask which
 * one to keep. Ignoring the prompt changes nothing — saving carries on normally.
 */
async function reportStartupFileState(): Promise<void> {
  const state = await manager.checkStartupFile();
  if (state.status !== 'differs') {
    return;
  }

  const choice = await vscode.window.showInformationMessage(
    `Bookmark Bridge: ${relativeBookmarksPath()} has ${state.fileCount} bookmark(s), this window has ${state.memoryCount}. Which one should be kept?`,
    'Export (overwrite the file)',
    'Import (replace the list)'
  );
  if (choice === 'Export (overwrite the file)') {
    await generateBookmarksFile();
  } else if (choice === 'Import (replace the list)') {
    await importBookmarksFile();
  }
}

/** `.vscode/bookmarks.json`, or the absolute path when it cannot be relative. */
function relativeBookmarksPath(): string {
  const file = manager.getBookmarksFile();
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!file) {
    return '.vscode/bookmarks.json';
  }
  if (!folder) {
    return file.fsPath;
  }
  const relative = path.relative(folder.uri.fsPath, file.fsPath);
  return relative && !relative.startsWith('..') ? relative.split(path.sep).join('/') : file.fsPath;
}

/**
 * The only way the bookmarks file is created: an explicit click, at least one
 * bookmark, fixed location `<workspace root>/.vscode/bookmarks.json`.
 */
async function generateBookmarksFile(): Promise<void> {
  const result = await manager.generateBookmarksFile();
  switch (result) {
    case 'ok': {
      const count = manager.getAll().reduce((total, entry) => total + entry.bookmarks.length, 0);
      vscode.window.showInformationMessage(
        `Bookmark Bridge: ${count} bookmark(s) written to ${relativeBookmarksPath()}.`
      );
      break;
    }
    case 'empty':
      vscode.window.showWarningMessage(
        'Bookmark Bridge: add at least one bookmark before generating the file.'
      );
      break;
    case 'no-folder':
      vscode.window.showWarningMessage('Bookmark Bridge: open a folder first.');
      break;
    default:
      vscode.window.showWarningMessage('Bookmark Bridge: the bookmarks file could not be written.');
      break;
  }
}

/** Reads the fixed file and merges it into the list. Never writes anything. */
async function importBookmarksFile(): Promise<void> {
  const result = await manager.importBookmarksFile();
  if (result.status === 'ok') {
    vscode.window.showInformationMessage(
      `Bookmark Bridge: replaced the list with ${result.count} bookmark(s) from ${relativeBookmarksPath()}` +
        (result.skipped > 0 ? ` (${result.skipped} entry/entries could not be resolved).` : '.')
    );
    return;
  }
  switch (result.status) {
    case 'missing':
      vscode.window.showWarningMessage(
        'Bookmark Bridge: no .vscode/bookmarks.json in this workspace.'
      );
      break;
    case 'no-folder':
      vscode.window.showWarningMessage('Bookmark Bridge: open a folder first.');
      break;
    case 'invalid':
      vscode.window.showWarningMessage(
        'Bookmark Bridge: .vscode/bookmarks.json is not valid bookmarks JSON.'
      );
      break;
    default:
      vscode.window.showInformationMessage(
        'Bookmark Bridge: .vscode/bookmarks.json contains no bookmarks for this workspace.'
      );
      break;
  }
}

/**
 * Manual repair: moves one of the bookmarks of the current file onto the line the
 * cursor is on, refreshing the snippet that is stored with it.
 */
async function moveBookmarkToCursor(): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Bookmark Bridge: open a file first.');
    return;
  }

  const uri = editor.document.uri.toString();
  const targetLine = editor.selection.active.line;
  const candidates = manager.get(uri).filter((bookmark) => bookmark.line !== targetLine);
  if (candidates.length === 0) {
    vscode.window.showInformationMessage(
      'Bookmark Bridge: there is no other bookmark in this file to move here.'
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(
    candidates.map((bookmark) => ({
      label: bookmark.label || bookmark.preview || `Line ${bookmark.line + 1}`,
      description: `Line:${bookmark.line + 1}`,
      line: bookmark.line,
    })),
    {
      title: `Move a bookmark to line ${targetLine + 1}`,
      placeHolder: 'Pick the bookmark that belongs on this line',
    }
  );
  if (!picked) {
    return;
  }

  const preview = makePreview(editor.document.lineAt(targetLine).text);
  reportMoveResult(manager.moveBookmark(uri, picked.line, targetLine, preview), targetLine);
}

/** Reports the outcome of a move / re-anchor of a single bookmark. */
function reportMoveResult(
  result: 'moved' | 'refreshed' | 'occupied' | 'missing',
  line: number
): void {
  switch (result) {
    case 'moved':
      status(`Bookmark moved to line ${line + 1}`);
      break;
    case 'refreshed':
      status(`Bookmark re-anchored to line ${line + 1} (snippet updated)`);
      break;
    case 'occupied':
      vscode.window.showWarningMessage(
        `Bookmark Bridge: line ${line + 1} already has a bookmark. Remove that one first, or move this bookmark to another line.`
      );
      break;
    default:
      vscode.window.showWarningMessage('Bookmark Bridge: that bookmark no longer exists.');
      break;
  }
}

/**
 * Prints what the extension currently thinks about the bookmarks of the active
 * file: stored snippet, real line text, match score and stale flag.
 */
async function showDiagnostics(context: vscode.ExtensionContext): Promise<void> {
  const channel = vscode.window.createOutputChannel('Bookmark Bridge');
  channel.show(true);

  const version = String(context.extension.packageJSON.version ?? '?');
  channel.appendLine(`Bookmark Bridge ${version}`);
  channel.appendLine(`bookmarks file: ${manager.getBookmarksFile()?.fsPath ?? '(no folder open)'}`);
  const resolve = manager.getLastResolve();
  channel.appendLine(
    resolve
      ? `last verification: ${new Date(resolve.at).toLocaleTimeString()} (moved ${resolve.moved}, stale ${resolve.stale})`
      : 'last verification: never ran'
  );
  channel.appendLine(`last text change: ${manager.getLastEdit() ?? '(none yet)'}`);
  const recent = manager.getRecentEdits();
  if (recent.length > 0) {
    channel.appendLine('recent edits (newest first):');
    for (const entry of recent) {
      channel.appendLine(`  ${entry}`);
    }
  }
  channel.appendLine('');

  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    channel.appendLine('Open a bookmarked file first.');
    return;
  }

  const key = editor.document.uri.toString();
  channel.appendLine(
    `${vscode.workspace.asRelativePath(editor.document.uri, false)} — ${editor.document.lineCount} lines, dirty: ${editor.document.isDirty}`
  );

  const rows = manager.describeBookmarks(
    key,
    editor.document.lineCount,
    (index) => editor.document.lineAt(index).text
  );
  if (rows.length === 0) {
    channel.appendLine('  (no bookmarks in this file)');
  } else {
    for (const row of rows) {
      channel.appendLine(`  ${row}`);
    }
  }
}

/** Tree action: moves the clicked bookmark onto the editor's cursor line. */
function moveBookmarkHere(node?: BookmarkNode): void {
  if (!node) {
    return;
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.toString() !== node.uri.toString()) {
    vscode.window.showInformationMessage(
      'Bookmark Bridge: put the cursor in that file first, then run this again.'
    );
    return;
  }

  const line = editor.selection.active.line;
  const preview = makePreview(editor.document.lineAt(line).text);
  reportMoveResult(manager.moveBookmark(node.uri.toString(), node.line, line, preview), line);
}

async function editLabel(node: BookmarkNode): Promise<void> {
  const uri = node.uri.toString();
  const input = await vscode.window.showInputBox({
    title: 'Bookmark Label',
    prompt: 'Type a label. Leave it empty to remove the bookmark.',
    value: node.label ?? '',
  });
  if (input === undefined) {
    return;
  }
  const label = input.trim();
  if (label) {
    manager.setLabel(uri, node.line, label);
  } else {
    manager.remove(uri, node.line);
  }
}

// -------------------------------------------------------------- navigation

function jumpToAdjacentBookmark(forward: boolean): void {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  const uri = editor.document.uri.toString();
  const bookmarks = manager.get(uri);
  if (bookmarks.length === 0) {
    status('No bookmarks in this file');
    return;
  }

  const line = editor.selection.active.line;
  const target = forward
    ? bookmarks.find((b) => b.line > line) ?? bookmarks[0]
    : [...bookmarks].reverse().find((b) => b.line < line) ?? bookmarks[bookmarks.length - 1];

  goToLocation(editor, target.line, target.column, false);
}

function goToLocation(
  editor: vscode.TextEditor,
  line: number,
  column: number,
  preserveFocus: boolean
): void {
  const position = new vscode.Position(Math.min(line, editor.document.lineCount - 1), column);
  const selection = new vscode.Selection(position, position);
  editor.selection = selection;
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
  if (!preserveFocus) {
    void vscode.window.showTextDocument(editor.document, {
      viewColumn: editor.viewColumn,
      preserveFocus: false,
      preview: false,
    });
  }
}

async function openLocation(uri: vscode.Uri, line: number, column: number): Promise<void> {
  const preserveFocus = config().get<boolean>('preserveFocusWhenOpeningFromTree', false);
  const document = await vscode.workspace.openTextDocument(uri);
  const editor = await vscode.window.showTextDocument(document, {
    preserveFocus,
    preview: false,
  });
  const position = new vscode.Position(Math.max(0, Math.min(line, document.lineCount - 1)), column);
  const selection = new vscode.Selection(position, position);
  editor.selection = selection;
  editor.revealRange(selection, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
}

function openBookmark(uri: vscode.Uri, line: number, column: number): Promise<void> {
  return openLocation(uri, line, column);
}

interface BookmarkPick extends vscode.QuickPickItem {
  uri: vscode.Uri;
  line: number;
  column: number;
}

async function listBookmarks(allFiles: boolean): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  const entries = allFiles
    ? manager.getAll()
    : editor
      ? [{ uri: editor.document.uri, bookmarks: manager.get(editor.document.uri.toString()) }]
      : [];

  const items: BookmarkPick[] = [];
  for (const entry of entries) {
    for (const bookmark of entry.bookmarks) {
      items.push({
        label: bookmark.label ?? bookmark.preview ?? `Line ${bookmark.line + 1}`,
        description: `${relativePath(entry.uri)}:${bookmark.line + 1}`,
        uri: entry.uri,
        line: bookmark.line,
        column: bookmark.column,
      });
    }
  }

  if (items.length === 0) {
    vscode.window.showInformationMessage(
      allFiles ? 'No bookmarks in this workspace yet.' : 'No bookmarks in the current file.'
    );
    return;
  }

  const picked = await vscode.window.showQuickPick(items, {
    title: allFiles ? 'Bookmarks in All Files' : 'Bookmarks in Current File',
    matchOnDescription: true,
    placeHolder: 'Select a bookmark to jump to it',
  });
  if (picked) {
    await openLocation(picked.uri, picked.line, picked.column);
  }
}

function clearBookmarks(allFiles: boolean): void {
  if (allFiles) {
    manager.removeAll();
    status('All bookmarks removed');
    return;
  }
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    return;
  }
  manager.removeFile(editor.document.uri.toString());
  status('Bookmarks removed from this file');
}

/**
 * The feature the stock Bookmarks extension lacks: from the cursor position
 * back to the entry inside the bookmark list.
 */
async function revealCurrentLineInTree(nearestOnly: boolean): Promise<void> {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    vscode.window.showInformationMessage('Open a file first.');
    return;
  }

  const uri = editor.document.uri.toString();
  const line = editor.selection.active.line;
  const bookmarks = manager.get(uri);

  if (bookmarks.length === 0) {
    vscode.window.showInformationMessage('This file has no bookmarks yet.');
    return;
  }

  let target = bookmarks.find((b) => b.line === line);

  if (!target) {
    const byDistance = [...bookmarks].sort(
      (a, b) => Math.abs(a.line - line) - Math.abs(b.line - line)
    );
    const nearest = byDistance[0];
    const maxDistance = config().get<number>('revealDistance', 20);

    if (nearest && (nearestOnly || Math.abs(nearest.line - line) <= maxDistance)) {
      target = nearest;
    } else if (nearest) {
      const choice = await vscode.window.showInformationMessage(
        `No bookmark on line ${line + 1}. The nearest bookmark is on line ${nearest.line + 1}.`,
        'Reveal it'
      );
      if (choice !== 'Reveal it') {
        return;
      }
      target = nearest;
    }
  }

  if (!target) {
    return;
  }

  const revealed = await provider.revealInTree(treeView, uri, target.line);
  if (!revealed) {
    vscode.window.showWarningMessage('Could not reveal the bookmark in the Bookmarks view.');
  }
}
