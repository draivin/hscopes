import * as assert from 'assert';
import * as vscode from 'vscode';
import * as api from '../src/hscopes';

suite('Scope Info', function () {
  this.timeout(8000);
  let scopes: api.HScopesAPI;

  suiteSetup(async () => {
    const extension = vscode.extensions.getExtension<api.HScopesAPI>('draivin.hscopes');
    scopes = await extension.activate();
  });

  test('getScopeForLanguage maps HTML to its contributed grammar', () => {
    assert.ok(scopes.getScopeForLanguage('html')?.startsWith('text.html.'));
    assert.strictEqual(scopes.getScopeForLanguage('hscopes-unknown-language'), null);
  });

  test('getGrammar exposes the TextMate tokenizer', async () => {
    const grammar = await scopes.getGrammar('text.html.basic');
    assert.ok(grammar);
    const { tokens } = grammar.tokenizeLine('<!DOCTYPE html><body></body>', null);
    assert.ok(tokens.length > 2);
    assert.strictEqual(tokens[0].startIndex, 0);
    assert.strictEqual(tokens[0].scopes[0], 'text.html.basic');
    assert.ok(tokens.some(({ scopes }) => scopes.some((scope) => scope.includes('doctype'))));
  });

  test('getScopeAt returns a token and is current during document change listeners', async () => {
    const content = '<!DOCTYPE html>';
    const grammar = await scopes.getGrammar(scopes.getScopeForLanguage('html'));
    const document = await vscode.workspace.openTextDocument({ language: 'html', content });
    const editor = await vscode.window.showTextDocument(document);
    const position = new vscode.Position(0, 2);
    const expected = grammar.tokenizeLine(content, null).tokens.find((token) =>
      token.startIndex <= position.character && position.character < token.endIndex
    );

    let token = scopes.getScopeAt(document, position);
    for (let attempt = 0; !token && attempt < 60; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      token = scopes.getScopeAt(document, position);
    }
    assert.deepStrictEqual(token, {
      text: 'DOCTYPE',
      range: new vscode.Range(0, expected.startIndex, 0, expected.endIndex),
      scopes: expected.scopes,
    });

    let duringEdit: api.Token;
    const changes = vscode.workspace.onDidChangeTextDocument((event) => {
      if (event.document === document && event.contentChanges.length) {
        duringEdit = scopes.getScopeAt(document, position);
      }
    });
    try {
      assert.ok(await editor.edit((edit) => edit.replace(new vscode.Range(0, 2, 0, 9), 'doctype')));
      assert.strictEqual(duringEdit?.text, 'doctype');
    } finally {
      changes.dispose();
    }
  });

  test('getScopeAtResult reports pending and becomes ready through background warmup', async () => {
    const content = '/*\n' + 'inside the comment\n'.repeat(1200) + '*/';
    const position = new vscode.Position(1200, 3);
    let onOpen: api.ScopeLookupResult;
    const opened = vscode.workspace.onDidOpenTextDocument((document) => {
      if (document.languageId === 'javascript' && document.lineCount === 1202) {
        onOpen = scopes.getScopeAtResult(document, position);
      }
    });
    try {
      const document = await vscode.workspace.openTextDocument({ language: 'javascript', content });
      assert.deepStrictEqual(onOpen, { status: 'pending' });

      let result = scopes.getScopeAtResult(document, position);
      for (let attempt = 0; result.status === 'pending' && attempt < 60; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        result = scopes.getScopeAtResult(document, position);
      }
      if (result.status !== 'ready') assert.fail(`Expected a warmed token, got ${result.status}`);
      assert.ok(result.token.scopes.includes('comment.block.js'));
      assert.deepStrictEqual(result.token, scopes.getScopeAt(document, position));
    } finally {
      opened.dispose();
    }
  });

  test('getScopeAtResult distinguishes a document without a TextMate grammar', async () => {
    const document = await vscode.workspace.openTextDocument({ language: 'plaintext', content: 'plain text' });
    const position = new vscode.Position(0, 0);
    assert.deepStrictEqual(scopes.getScopeAtResult(document, position), { status: 'no-grammar' });
    assert.strictEqual(scopes.getScopeAt(document, position), null);
  });
});
