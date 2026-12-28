// Standalone entry for the optional editor. The application still owns the
// file buffer, version checks and draft lifetime. No filesystem or network API.
import { intelligence } from "./editor-intelligence.mjs";
import { basicSetup } from "codemirror";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, keymap } from "@codemirror/view";
import { indentWithTab } from "@codemirror/commands";
import { foldKeymap, indentUnit } from "@codemirror/language";
import { openSearchPanel, selectNextOccurrence } from "@codemirror/search";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";

function language(path) {
  const ext = path.split(".").pop().toLowerCase();
  if (/^(?:[mc]?[jt]s|[jt]sx)$/.test(ext))
    return javascript({typescript:ext.includes("ts"), jsx:ext.endsWith("x")});
  const modes = {html,htm:html,py:python,css,json,md:markdown,markdown};
  return Object.hasOwn(modes,ext) ? modes[ext]() : [];
}

const phrases = EditorState.phrases.of({
  "Find":"查找","Replace":"替换","next":"下一个","previous":"上一个","all":"全部",
  "replace":"替换","replace all":"全部替换","close":"关闭","Close panel":"关闭",
  "match case":"区分大小写","regexp":"正则","by word":"全词","current match":"当前匹配",
  "unfold":"展开","fold":"折叠","Fold line":"折叠行","Unfold line":"展开行",
  "go to line":"跳转到行","Go to line":"跳转到行","go":"跳转",
});

export function createAdvancedEditor({parent,path,text,anchor,head,label,change,save,status,readImport,openDefinition,note}) {
  const assist = intelligence({path,readImport,openDefinition,note});
  const access = new Compartment();
  let syncing = false, locked = false;
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc:text, selection:{anchor,head},
      extensions:[
        phrases, access.of([]), EditorView.contentAttributes.of({"aria-label":label,spellcheck:"false"}),
        keymap.of([
          {key:"Mod-s",run:() => { void save(); return true; }},
          {key:"Mod-d",run:selectNextOccurrence},
          ...assist.keys, indentWithTab, ...foldKeymap,
        ]),
        basicSetup, language(path), assist.extensions,
        indentUnit.of(/^[ \t]+/m.exec(text)?.[0].startsWith("\t") ? "\t" : /^ {4}/m.test(text) ? "    " : "  "),
        EditorView.updateListener.of(update => {
          if (update.docChanged && !syncing) change(update.state.doc.toString());
          if (update.selectionSet || update.docChanged) describe(update.state);
        }),
      ],
    }),
  });
  function describe({doc,selection}) {
    const line = doc.lineAt(selection.main.head);
    status(line.number,selection.main.head-line.from+1,doc.lines,selection.ranges.length);
  }
  describe(view.state);
  view.dispatch({scrollIntoView:true});
  return {
    sync(value,readOnly) {
      const transaction = {};
      if (readOnly !== locked) {
        locked = readOnly;
        transaction.effects = access.reconfigure([EditorState.readOnly.of(locked),EditorView.editable.of(!locked)]);
      }
      if (value !== view.state.doc.toString()) {
        transaction.changes = {from:0,to:view.state.doc.length,insert:value};
        transaction.annotations = Transaction.addToHistory.of(false);
      }
      if (!transaction.effects && !transaction.changes) return;
      syncing = true;
      try { view.dispatch(transaction); } finally { syncing = false; }
    },
    goToLine(line) {
      const {from,to}=view.state.doc.line(line);
      view.dispatch({selection:{anchor:from,head:to},scrollIntoView:true});
      view.focus();
    },
    find: () => openSearchPanel(view),
    focus: () => view.focus(),
    selections: () => view.state.selection.ranges.map(({from,to}) => ({from,to,text:view.state.sliceDoc(from,to)})),
    main: () => view.state.selection.main,
    describe: () => describe(view.state),
    typed: assist.typed,
    action: name => { if (Object.hasOwn(assist.commands,name)) return assist.commands[name](view); },
    destroy: () => { assist.destroy(); view.destroy(); },
  };
}
