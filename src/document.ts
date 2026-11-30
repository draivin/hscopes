import * as vscode from 'vscode';
import * as api from './hscopes';
import * as tm from 'vscode-textmate';

interface LineRange {
  start: number;
  end: number;
}

const WARMUP_BUDGET_MS = 8;
const WARMUP_LINE_LIMIT = 512;
// A large paste must not pass an arbitrarily large spread as function arguments.
const SPLICE_INSERT_LIMIT = 4096;

export class DocumentController implements vscode.Disposable {
  // Entries are aligned to the current document. Only the prefix before the first
  // dirty range is valid, since an earlier edit can change the incoming state.
  private lines: (tm.ITokenizeLineResult | undefined)[] = [];
  private dirty: LineRange[] = [];
  private version: number;
  private warmup: NodeJS.Immediate | undefined;

  constructor(
    private readonly document: vscode.TextDocument,
    private readonly grammar: Pick<tm.IGrammar, 'tokenizeLine'>
  ) {
    this.refresh();
  }

  dispose() {
    if (this.warmup) clearImmediate(this.warmup);
    this.warmup = undefined;
  }

  refresh() {
    this.version = this.document.version;
    this.lines = new Array(this.document.lineCount);
    this.dirty = [{ start: 0, end: this.document.lineCount - 1 }];
    this.warmSlice();
  }

  warmForCursor(line: number) {
    if (this.dirty[0]?.start <= line) this.warmSlice(line);
  }

  getScopeAt(position: vscode.Position): api.Token | null {
    if (this.version !== this.document.version) return null;
    position = this.document.validatePosition(position);
    // Keep the synchronous API usable even if a caller reaches a cold line.
    while (this.dirty[0]?.start <= position.line) this.tokenizeNextLine();
    return this.readToken(position);
  }

  getCachedScopeAt(position: vscode.Position): api.Token | null | undefined {
    if (this.version !== this.document.version) return undefined;
    position = this.document.validatePosition(position);
    if (this.dirty[0]?.start <= position.line) return undefined;
    return this.readToken(position);
  }

  private readToken(position: vscode.Position): api.Token | null {
    const tokens = this.lines[position.line].tokens;
    const token = tokens.find((item) =>
      item.startIndex <= position.character && position.character < item.endIndex
    ) ?? tokens[tokens.length - 1];
    if (!token) return null;

    return {
      range: new vscode.Range(position.line, token.startIndex, position.line, token.endIndex),
      text: this.document.lineAt(position.line).text.substring(token.startIndex, token.endIndex),
      // Callers own the returned scopes, even though the tokens are now cached.
      scopes: token.scopes.slice(),
    };
  }

  applyChanges(changes: readonly vscode.TextDocumentContentChangeEvent[]) {
    if (this.version === this.document.version) return;
    if (changes.length === 0) {
      this.refresh();
      return;
    }

    const firstUncachedLine = this.dirty[0]?.start ?? this.lines.length;
    const wasWarm = this.dirty.length === 0;
    const changesInReverse = changes.length === 1 ? changes :
      [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset);
    let affectedCachedLine = false;
    for (const change of changesInReverse) {
      const start = change.range.start.line;
      const oldEnd = change.range.end.line;
      const newEnd = start + (change.text.match(/\r\n|[\r\n]/g)?.length ?? 0);
      affectedCachedLine = affectedCachedLine || start < firstUncachedLine;
      this.alignChange(start, oldEnd, newEnd);
    }

    if (this.lines.length !== this.document.lineCount) {
      this.refresh();
      return;
    }

    this.mergeDirtyRanges();
    this.version = this.document.version;
    if (wasWarm) {
      this.warmSlice();
    } else {
      if (affectedCachedLine) this.warmSlice(this.dirty[0].start);
      this.scheduleWarmup();
    }
  }

  private alignChange(start: number, oldEnd: number, newEnd: number) {
    const delta = newEnd - oldEnd;
    // Keep the old ending state at the end of the replacement for comparison.
    // Entries after it still represent the same lines, now at their new indexes.
    if (delta > SPLICE_INSERT_LIMIT) {
      this.lines = this.lines.slice(0, oldEnd).concat(new Array(delta), this.lines.slice(oldEnd));
    } else if (delta > 0) {
      this.lines.splice(oldEnd, 0, ...new Array(delta));
    } else if (delta < 0) {
      this.lines.splice(newEnd, -delta);
    }

    for (const range of this.dirty) {
      if (range.end < start) continue;
      if (range.start > oldEnd) {
        range.start += delta;
        range.end += delta;
      } else {
        range.start = Math.min(range.start, start);
        range.end = Math.max(range.end + delta, newEnd);
      }
    }
    this.dirty.push({ start, end: newEnd });
  }

  private mergeDirtyRanges() {
    if (this.dirty.length < 2) return;
    this.dirty.sort((a, b) => a.start - b.start);
    const merged: LineRange[] = [];
    for (const range of this.dirty) {
      const previous = merged[merged.length - 1];
      if (previous && range.start <= previous.end + 1) {
        previous.end = Math.max(previous.end, range.end);
      } else {
        merged.push(range);
      }
    }
    this.dirty = merged;
  }

  private tokenizeNextLine() {
    const range = this.dirty[0];
    const index = range.start;
    const old = this.lines[index];
    const previousState = index > 0 ? this.lines[index - 1].ruleStack : null;
    const current = this.grammar.tokenizeLine(this.document.lineAt(index).text, previousState);
    this.lines[index] = current;

    if (index < range.end) {
      range.start++;
      return;
    }
    const downstream = index + 1;
    if (downstream < this.lines.length &&
        this.dirty[1]?.start !== downstream &&
        (!old || !current.ruleStack.equals(old.ruleStack))) {
      range.start = range.end = downstream;
    } else {
      this.dirty.shift();
    }
  }

  private warmSlice(through = this.lines.length - 1) {
    if (this.version !== this.document.version) return;
    const deadline = Date.now() + WARMUP_BUDGET_MS;
    for (let count = 0; count < WARMUP_LINE_LIMIT && this.dirty[0]?.start <= through; count++) {
      this.tokenizeNextLine();
      if (Date.now() >= deadline) break;
    }
    this.scheduleWarmup();
  }

  private scheduleWarmup() {
    if (this.warmup || !this.dirty.length) return;
    this.warmup = setImmediate(() => {
      this.warmup = undefined;
      try {
        this.warmSlice();
      } catch (error) {
        console.error('HyperScopes: Unable to warm document scopes.', error);
      }
    });
  }
}
