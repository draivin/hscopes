import * as assert from 'assert';
import * as vscode from 'vscode';
import * as tm from 'vscode-textmate';
import { DocumentController } from '../src/document';
import { HScopesAPI } from '../src/hscopes';

suite('Document scope cache', () => {
  let grammar: tm.IGrammar;
  let controller: DocumentController;
  let changes: vscode.Disposable;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension<HScopesAPI>('draivin.hscopes');
    const scopes = await extension.activate();
    grammar = await scopes.getGrammar('source.js') as tm.IGrammar;
    assert.ok(grammar);
  });

  teardown(() => {
    changes?.dispose();
    controller?.dispose();
  });

  function track(document: vscode.TextDocument, applyImmediately = true) {
    let calls = 0;
    let pending: readonly vscode.TextDocumentContentChangeEvent[];
    const countingGrammar: Pick<tm.IGrammar, 'tokenizeLine'> = {
      tokenizeLine(text, previousState) {
        calls++;
        return grammar.tokenizeLine(text, previousState);
      },
    };
    controller = new DocumentController(document, countingGrammar);
    changes = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document !== document || !event.contentChanges.length) return;
      pending = event.contentChanges;
      if (applyImmediately) controller.applyChanges(pending);
    });
    return {
      calls: () => calls,
      applyPending: () => controller.applyChanges(pending),
    };
  }

  function assertMatchesFreshTokenization(document: vscode.TextDocument) {
    let previousState: tm.StateStack = null;
    for (let line = 0; line < document.lineCount; line++) {
      const text = document.lineAt(line).text;
      const { tokens, ruleStack } = grammar.tokenizeLine(text, previousState);
      previousState = ruleStack;
      for (let column = 0; column <= text.length; column++) {
        const expected = tokens.find((token) => token.startIndex <= column && column < token.endIndex)
          ?? tokens[tokens.length - 1];
        assert.deepStrictEqual(controller.getScopeAt(new vscode.Position(line, column)), {
          range: new vscode.Range(line, expected.startIndex, line, expected.endIndex),
          text: text.substring(expected.startIndex, expected.endIndex),
          scopes: expected.scopes,
        }, `Token at ${line}:${column}`);
      }
    }
  }

  async function openEditor(content: string) {
    const document = await vscode.workspace.openTextDocument({ language: 'javascript', content });
    return vscode.window.showTextDocument(document);
  }

  test('reuses tokens and stops when a same-line edit leaves the grammar state unchanged', async () => {
    const editor = await openEditor('const a = 1;\nconst b = 2;\nconst c = 3;\n');
    const { calls } = track(editor.document);
    const position = new vscode.Position(1, 6);
    assertMatchesFreshTokenization(editor.document);
    const before = calls();

    const token = controller.getScopeAt(position);
    token.scopes.length = 0;
    assert.ok(controller.getScopeAt(position).scopes.length);
    assert.strictEqual(calls(), before);

    assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(1, 6, 1, 7), 'longer')));
    assertMatchesFreshTokenization(editor.document);
    assert.strictEqual(calls() - before, 1);
  });

  test('realigns multiline changes, including edits on the same line and undo/redo', async () => {
    const editor = await openEditor('const a = 1;\r\n/* comment\r\nstill comment */\r\nlet b = 2;\r\nlet c = 3;\r\nlet d = 4;');
    track(editor.document);
    assertMatchesFreshTokenization(editor.document);

    assert.ok(await editor.edit((edit) => {
      edit.delete(new vscode.Range(1, 0, 2, 0));
      edit.insert(new vscode.Position(3, 0), '/*\r\n');
      edit.insert(new vscode.Position(3, 10), '\r\n');
      edit.replace(new vscode.Range(5, 0, 5, 3), '*/\r\nconst');
    }));
    assertMatchesFreshTokenization(editor.document);

    await vscode.commands.executeCommand('undo');
    assertMatchesFreshTokenization(editor.document);
    await vscode.commands.executeCommand('redo');
    assertMatchesFreshTokenization(editor.document);

    assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(0, 0, 4, 0), 'const z = 0;\r\n')));
    assertMatchesFreshTokenization(editor.document);
  });

  test('preserves clean lines between disjoint insertions and deletions', async () => {
    const editor = await openEditor(Array.from({ length: 32 }, (_, i) => `const line${i} = ${i};`).join('\n'));
    const { calls } = track(editor.document);
    assertMatchesFreshTokenization(editor.document);
    const before = calls();

    assert.ok(await editor.edit((edit) => {
      edit.delete(new vscode.Range(8, 0, 9, 0));
      edit.insert(new vscode.Position(22, 0), 'const added = 1;\n');
    }));
    assertMatchesFreshTokenization(editor.document);
    assert.strictEqual(calls() - before, 3);
  });

  test('does not return old tokens after the document version changes', async () => {
    const editor = await openEditor('let example = 1;');
    const { applyPending } = track(editor.document, false);
    const position = new vscode.Position(0, 4);
    assert.strictEqual(controller.getScopeAt(position).text, 'example');
    assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(0, 4, 0, 11), 'updated')));
    assert.strictEqual(controller.getScopeAt(position), null);
    assert.strictEqual(controller.getCachedScopeAt(position), undefined);
    applyPending();
    assert.strictEqual(controller.getScopeAt(position).text, 'updated');
  });

  test('chunks a cold document while preserving synchronous lookup at a distant line', async () => {
    const content = ['/*', ...Array(1050).fill('inside the comment'), '*/', 'const a = 1;'].join('\n');
    const document = await vscode.workspace.openTextDocument({ language: 'javascript', content });
    const { calls } = track(document);
    assert.ok(calls() > 0 && calls() < document.lineCount);
    const position = new vscode.Position(document.lineCount - 3, 3);
    const before = calls();
    assert.strictEqual(controller.getCachedScopeAt(position), undefined);
    assert.strictEqual(calls(), before);
    const token = controller.getScopeAt(position);
    assert.ok(token.scopes.includes('comment.block.js'));
    assert.deepStrictEqual(controller.getCachedScopeAt(position), token);
    assertMatchesFreshTokenization(document);
    assert.strictEqual(calls(), document.lineCount);
  });
});
