# HyperScopes

A meta-extension for vscode that provides TextMate scope information. Its
intended usage is as a library for other extensions to query scope information.

## Usage

Declare `draivin.hscopes` in your extension's `extensionDependencies` and copy
the [API declarations](src/hscopes.d.ts) into your source tree for TypeScript.

```ts
import * as vscode from 'vscode';
import type { HScopesAPI } from './hscopes';

async function example(document: vscode.TextDocument, position: vscode.Position) {
  const extension = vscode.extensions.getExtension<HScopesAPI>('draivin.hscopes');
  if (!extension) return;
  const scopes = await extension.activate();
  const result = scopes.getScopeAtResult(document, position);
  if (result.status === 'ready') return result.token.scopes;
}
```

`getScopeAtResult` reads the cache synchronously without starting tokenization.

- `ready` includes a token for the current document version.
- `no-grammar` indicates that HyperScopes has no usable TextMate grammar for the document.
- `pending` indicates that the grammar is loading or the cache hasn't reached the requested
  line for the current document version. Call again when you next need the result.

The existing synchronous `getScopeAt` returns a token or `null`. With a loaded
grammar, it can tokenize through the requested line before returning.
