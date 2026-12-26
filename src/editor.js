import { autocompletion } from '@codemirror/autocomplete'
import { indentWithTab } from '@codemirror/commands'
import { python, pythonLanguage } from '@codemirror/lang-python'
import { HighlightStyle, indentUnit, syntaxHighlighting } from '@codemirror/language'
import { EditorState, Prec } from '@codemirror/state'
import { EditorView, keymap } from '@codemirror/view'
import { tags as t } from '@lezer/highlight'
import { basicSetup } from 'codemirror'

const theme = EditorView.theme({
  '&': { color: 'var(--text)' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.55' },
  '.cm-content': { caretColor: 'var(--accent)' },
  '.cm-cursor': { borderLeftColor: 'var(--accent)', borderLeftWidth: '2px' },
  '.cm-gutters': { background: 'var(--surface)', color: 'var(--muted)', border: '0' },
  '.cm-activeLine, .cm-activeLineGutter': { background: 'color-mix(in srgb, var(--tint) 45%, transparent)' },
  '&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground': {
    background: 'color-mix(in srgb, var(--accent) 30%, transparent)',
  },
  '.cm-tooltip, .cm-panels': { background: 'var(--surface)', color: 'var(--text)', borderColor: 'var(--line)' },
  '.cm-tooltip-autocomplete ul li[aria-selected]': { background: 'var(--accent)', color: 'var(--on-accent)' },
  '.cm-panel input, .cm-panel button': { backgroundImage: 'none' },
})

const colors = syntaxHighlighting(
  HighlightStyle.define([
    { tag: [t.keyword, t.operatorKeyword, t.modifier], color: 'var(--keyword)' },
    { tag: [t.string, t.special(t.string)], color: 'var(--string)' },
    { tag: [t.number, t.bool, t.null], color: 'var(--number)' },
    { tag: [t.function(t.definition(t.variableName)), t.definition(t.className), t.meta], color: 'var(--def)' },
    { tag: t.comment, color: 'var(--muted)', fontStyle: 'italic' },
  ]),
)

/** One CodeMirror view that switches between per-file states. */
export function createEditor(parent, { onChange, onRun, completeNames }) {
  const fromRuntime = async (context) => {
    const word = context.matchBefore(/[\w.]+/)
    if (!word || (!context.explicit && !word.text.includes('.'))) return null
    const found = await completeNames(word.text)
    if (!found?.length) return null
    const dot = word.text.lastIndexOf('.') + 1
    return {
      from: word.from + dot,
      options: found.map((f) => {
        const label = f.slice(dot).replace(/\($|\(\)$/, '')
        return { label, type: /\(/.test(f) ? 'function' : 'property' }
      }),
      validFor: /^\w*$/,
    }
  }
  const extensions = (path) => [
    Prec.highest(keymap.of([{ key: 'Mod-Enter', run: () => (onRun(), true) }])),
    basicSetup,
    keymap.of([indentWithTab]),
    indentUnit.of('    '),
    theme,
    colors,
    EditorView.contentAttributes.of({ 'aria-label': `Editor: ${path}` }),
    EditorView.updateListener.of((u) => u.docChanged && onChange(path)),
    ...(path.endsWith('.py')
      ? [python(), autocompletion(), pythonLanguage.data.of({ autocomplete: fromRuntime })]
      : [EditorView.lineWrapping]),
  ]
  const view = new EditorView({ parent })
  return {
    view,
    createState: (path, doc) => EditorState.create({ doc, extensions: extensions(path) }),
    goToLine(n) {
      const line = view.state.doc.line(Math.min(n, view.state.doc.lines))
      view.dispatch({ selection: { anchor: line.from }, effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
      view.focus()
    },
  }
}
