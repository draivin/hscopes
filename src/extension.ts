// The module 'vscode' contains the VS Code extensibility API
// Import the module and reference it with the alias vscode in your code below
import * as vscode from 'vscode';
import * as tm from 'vscode-textmate';
import * as oniguruma from 'vscode-oniguruma';
import * as path from 'path';
import * as fs from 'fs';
import { DocumentController } from './document';
import * as api from './hscopes';

const wasmBin = fs.readFileSync(
  path.join(__dirname, '../../node_modules/vscode-oniguruma/release/onig.wasm')
).buffer;
const vscodeOnigurumaLib = oniguruma.loadWASM(wasmBin).then(() => {
  return {
    createOnigScanner: (sources: any) => oniguruma.createOnigScanner(sources),
    createOnigString: (s: any) => oniguruma.createOnigString(s),
  };
});

type DocumentStatus =
  | { kind: 'loading' }
  | { kind: 'no-grammar' }
  | { kind: 'ready'; controller: DocumentController };

const documents = new Map<vscode.TextDocument, DocumentStatus>();

export let registry: tm.Registry;

interface ExtensionGrammar {
  language?: string;
  scopeName?: string;
  path?: string;
  embeddedLanguages?: { [scopeName: string]: string };
  injectTo?: string[];
}
interface ExtensionPackage {
  contributes?: {
    languages?: { id: string; configuration: string }[];
    grammars?: ExtensionGrammar[];
  };
}

function getLanguageScopeName(languageId: string): string {
  try {
    const languages = vscode.extensions.all
      .filter(
        (x) => x.packageJSON && x.packageJSON.contributes && x.packageJSON.contributes.grammars
      )
      .reduce(
        (a: ExtensionGrammar[], b) => [
          ...a,
          ...(b.packageJSON as ExtensionPackage).contributes.grammars,
        ],
        []
      );
    const matchingLanguages = languages.filter((g) => g.language === languageId);

    if (matchingLanguages.length > 0) {
      // console.info(`Mapping language ${languageId} to initial scope ${matchingLanguages[0].scopeName}`);
      return matchingLanguages[0].scopeName;
    }
  } catch (err) {}
  return undefined;
}

export let workspaceState: vscode.Memento;

/** initialize everything; main entry point */
export function activate(context: vscode.ExtensionContext): api.HScopesAPI {
  workspaceState = context.workspaceState;

  context.subscriptions.push(vscode.workspace.onDidOpenTextDocument(openDocument));
  context.subscriptions.push(vscode.workspace.onDidCloseTextDocument(closeDocument));
  // Register before grammar loading so dependent extensions see edits applied
  // to the cache before their own document change listeners run.
  context.subscriptions.push(vscode.workspace.onDidChangeTextDocument(({ document, contentChanges }) => {
    const status = documents.get(document);
    if (status?.kind === 'ready') status.controller.applyChanges(contentChanges);
  }));
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor(warmActiveEditor));

  reloadGrammar();

  const api: api.HScopesAPI = {
    reloadScope(document: vscode.TextDocument): boolean {
      const status = documents.get(document);
      if (status?.kind === 'ready') {
        status.controller.refresh();
        return true;
      }
      return false;
    },
    getScopeAt(document: vscode.TextDocument, position: vscode.Position): api.Token | null {
      try {
        const status = documents.get(document);
        if (status?.kind === 'ready') {
          return status.controller.getScopeAt(position);
        }
      } catch (err) {}
      return null;
    },
    getScopeAtResult(document: vscode.TextDocument, position: vscode.Position): api.ScopeLookupResult {
      const status = documents.get(document);
      if (status?.kind === 'no-grammar' || document.isClosed) return { status: 'no-grammar' };
      if (!status || status.kind === 'loading') return { status: 'pending' };

      const token = status.controller.getCachedScopeAt(position);
      if (token === undefined) return { status: 'pending' };
      if (token === null) return { status: 'no-grammar' };
      return { status: 'ready', token };
    },
    getScopeForLanguage(language: string): string | null {
      return getLanguageScopeName(language) || null;
    },
    async getGrammar(scopeName: string): Promise<api.IGrammar | null> {
      try {
        if (registry) return await registry.loadGrammar(scopeName);
      } catch (err) {}
      return null;
    },
  };

  context.subscriptions.push(
    vscode.commands.registerTextEditorCommand('hscopes.reloadCurrentDocument', (editor) => {
      api.reloadScope(editor.document);
    })
  );

  return api;
}

/** Re-read the settings and recreate substitutions for all documents */
function reloadGrammar() {
  try {
    registry = new tm.Registry({
      onigLib: vscodeOnigurumaLib,
      getInjections: (scopeName) => {
        let extensions = vscode.extensions.all.filter(
          (x) => x.packageJSON && x.packageJSON.contributes && x.packageJSON.contributes.grammars
        );

        let grammars = extensions.flatMap((e) => {
          return (e.packageJSON as ExtensionPackage).contributes!.grammars;
        });

        return grammars
          .filter((g) => g.injectTo && g.injectTo.some((s) => s === scopeName))
          .map((g) => g.scopeName);
      },

      loadGrammar: async (scopeName) => {
        try {
          let extensions = vscode.extensions.all.filter(
            (x) => x.packageJSON && x.packageJSON.contributes && x.packageJSON.contributes.grammars
          );

          let grammars = extensions.flatMap((e) => {
            return (e.packageJSON as ExtensionPackage).contributes!.grammars.map((g) => {
              return { extensionPath: e.extensionPath, ...g };
            });
          });

          const matchingGrammars = grammars.filter((g) => g.scopeName === scopeName);

          if (matchingGrammars.length > 0) {
            const grammar = matchingGrammars[0];
            const filePath = path.join(grammar.extensionPath, grammar.path);
            let content = await fs.promises.readFile(filePath, 'utf-8');
            return await tm.parseRawGrammar(content, filePath);
          }
        } catch (err) {
          console.error(`HyperScopes: Unable to load grammar for scope ${scopeName}.`, err);
        }
        return undefined;
      },
    });
  } catch (err) {
    registry = undefined;
    console.error(err);
  }

  // Recreate the documents
  unloadDocuments();
  for (const doc of vscode.workspace.textDocuments) openDocument(doc);
}

const blacklist = [
  '\\settings',
  '\\ignoredSettings',
  '\\launch',
  '\\token-styling',
  '\\textmate-colors',
  '\\workbench-colors',
];

async function openDocument(doc: vscode.TextDocument) {
  if (documents.has(doc) || doc.isClosed) return;

  const scopeName = registry && !blacklist.some((entry) => doc.fileName.startsWith(entry))
    ? getLanguageScopeName(doc.languageId)
    : undefined;
  if (!scopeName) {
    documents.set(doc, { kind: 'no-grammar' });
    return;
  }

  const loading: DocumentStatus = { kind: 'loading' };
  documents.set(doc, loading);
  try {
    const grammar = await registry.loadGrammar(scopeName);
    if (documents.get(doc) !== loading || doc.isClosed) return;
    if (grammar) {
      const controller = new DocumentController(doc, grammar);
      documents.set(doc, { kind: 'ready', controller });
      if (vscode.window.activeTextEditor?.document === doc) {
        warmActiveEditor(vscode.window.activeTextEditor);
      }
      return;
    }
  } catch (err) {}
  if (documents.get(doc) === loading) documents.set(doc, { kind: 'no-grammar' });
}

function warmActiveEditor(editor: vscode.TextEditor | undefined) {
  if (!editor) return;
  const status = documents.get(editor.document);
  if (status?.kind === 'ready') status.controller.warmForCursor(editor.selection.active.line);
}

function closeDocument(doc: vscode.TextDocument) {
  const status = documents.get(doc);
  if (status?.kind === 'ready') status.controller.dispose();
  documents.delete(doc);
}

function unloadDocuments() {
  for (const status of documents.values()) {
    if (status.kind === 'ready') status.controller.dispose();
  }
  documents.clear();
}

/** clean-up; this extension is being unloaded */
export function deactivate() {
  unloadDocuments();
}
