import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EditorState } from 'prosemirror-state';
import { historyPlugins, restoreHistory, serializeHistory, undoCommand, redoCommand } from '../src/client/features/editor/history.ts';
import { docFromLeaflet } from '../src/client/features/editor/leaflet.ts';
import { schema } from '../src/client/features/editor/schema.ts';
import { undoDepth, redoDepth } from 'prosemirror-history';

const create = (doc = docFromLeaflet({ title: 'T', pages: [] })) => EditorState.create({ doc, plugins: historyPlugins() });

test('undo history survives a save and reload, including undo/redo and media inserts', () => {
  let state = create();
  let time = 1_000_000;
  const type = (text: string) => {
    const tr = state.tr.insertText(text, state.doc.content.size - 1);
    tr.setTime(time += 2000);
    state = state.apply(tr);
  };
  type('Hello');
  type(' world');
  // Insert an image block at the end.
  const tr = state.tr.insert(state.doc.content.size, schema.nodes.image.create({ alt: 'pic', width: 2, height: 1 }));
  tr.setTime(time += 2000);
  state = state.apply(tr);
  // A non-undoable upload completion.
  let imagePos = -1;
  state.doc.descendants((node, pos) => { if (node.type.name === 'image') imagePos = pos; });
  state = state.apply(state.tr.setNodeAttribute(imagePos, 'blob', { $type: 'blob', ref: { $link: 'x' } }).setMeta('addToHistory', false));
  undoCommand(state, (t) => { state = state.apply(t); });
  redoCommand(state, (t) => { state = state.apply(t); });
  undoCommand(state, (t) => { state = state.apply(t); });
  const depth = undoDepth(state);
  const redoable = redoDepth(state);

  const log = JSON.parse(JSON.stringify(serializeHistory(state, 140 * 1024)));
  const restored = restoreHistory(log, state.doc, (doc) => create(doc));
  assert.ok(restored, 'history restored');
  assert.ok(restored!.doc.eq(state.doc));
  assert.equal(undoDepth(restored!), depth);
  assert.equal(redoDepth(restored!), redoable);
  let after = restored!;
  undoCommand(after, (t) => { after = after.apply(t); });
  assert.equal(after.doc.child(2).textContent, 'Hello');
});

test('a log that does not reproduce the saved document is ignored', () => {
  let state = create();
  state = state.apply(state.tr.insertText('abc', state.doc.content.size - 1));
  const log = serializeHistory(state, 140 * 1024);
  const other = docFromLeaflet({ title: 'Different', pages: [] });
  assert.equal(restoreHistory(log, other, (doc) => create(doc)), undefined);
  assert.equal(restoreHistory({ v: 2 }, state.doc, (doc) => create(doc)), undefined);
});

test('a tight byte budget sheds the oldest history but still restores', () => {
  let state = create();
  let time = 1_000_000;
  for (let i = 0; i < 40; i += 1) {
    const tr = state.tr.insertText(`Paragraph number ${i} with some words. `, state.doc.content.size - 1);
    tr.setTime(time += 5000);
    state = state.apply(tr);
  }
  const full = serializeHistory(state, 140 * 1024)!;
  const budget = Math.floor(new TextEncoder().encode(JSON.stringify(full)).length / 2);
  const small = serializeHistory(state, budget)!;
  assert.ok(small.events.length < full.events.length);
  assert.ok(new TextEncoder().encode(JSON.stringify(small)).length <= budget);
  const restored = restoreHistory(JSON.parse(JSON.stringify(small)), state.doc, (doc) => create(doc));
  assert.ok(restored?.doc.eq(state.doc));
  assert.ok(undoDepth(restored!) > 0);
  assert.equal(serializeHistory(state, 0), undefined);
});
