import { test } from 'node:test';
import assert from 'node:assert/strict';
import { patchChildren } from '../skills/open-loops/scripts/web/patch.js';

/** Just enough of a DOM node for patchChildren; `moves` counts how often a node was attached or detached. */
class Node {
  constructor(name, { keep, attrs = {} } = {}, ...children) {
    this.nodeName = name;
    this.nodeType = 1;
    this.dataset = keep ? { keep } : {};
    this.attrs = new Map(Object.entries(attrs));
    this.childNodes = children;
    this.moves = 0;
    for (const child of children) child.parent = this;
  }

  get firstChild() { return this.childNodes[0] ?? null; }

  get nextSibling() { return this.parent.childNodes[this.parent.childNodes.indexOf(this) + 1] ?? null; }

  get attributes() { return [...this.attrs].map(([name, value]) => ({ name, value })); }

  setAttribute(name, value) { this.attrs.set(name, value); }

  removeAttribute(name) { this.attrs.delete(name); }

  querySelectorAll() { return this.childNodes.flatMap((child) => [...(child.dataset.keep ? [child] : []), ...child.querySelectorAll()]); }

  remove() {
    this.parent.childNodes = this.parent.childNodes.filter((child) => child !== this);
    this.moves += 1;
  }

  insertBefore(node, before) {
    if (node.parent) node.remove();
    const at = before ? this.childNodes.indexOf(before) : this.childNodes.length;
    this.childNodes = [...this.childNodes.slice(0, at), node, ...this.childNodes.slice(at)];
    node.parent = this;
    node.moves += 1;
  }
}

const card = (id, attrs) => new Node('ARTICLE', { attrs }, new Node('H3'), new Node('DIV', { keep: id }));
const panelOf = (article) => article.childNodes.find((child) => child.dataset.keep);

test('an open artifact is never detached when the page around it is redrawn', () => {
  const old = card('a', { class: 'loop', title: 'old' });
  const panel = panelOf(old);
  const heading = old.childNodes[0];
  const app = new Node('DIV', {}, new Node('ASIDE'), new Node('MAIN', {}, old));
  const extra = card('b');

  patchChildren(app, [new Node('ASIDE'), new Node('MAIN', {}, extra, card('a', { class: 'loop new' }), new Node('P'))]);

  const main = app.childNodes[1];
  assert.deepEqual(main.childNodes.map((node) => node.nodeName), ['ARTICLE', 'ARTICLE', 'P']);
  assert.equal(main.childNodes[0], extra);
  assert.equal(panelOf(main.childNodes[1]), panel);
  assert.equal(panel.moves + old.moves + main.moves, 0);
  assert.notEqual(main.childNodes[1].childNodes[0], heading, 'the rest of the card is new');
  assert.deepEqual([...old.attrs], [['class', 'loop new']]);
});

test('what is gone from the new page is removed, and a changed order follows the new page', () => {
  const app = new Node('DIV', {}, card('a'), card('b'), card('c'));
  patchChildren(app, [card('c'), card('a')]);
  assert.deepEqual(app.childNodes.map((node) => panelOf(node).dataset.keep), ['c', 'a']);
  patchChildren(app, []);
  assert.equal(app.childNodes.length, 0);
});

test('a node the caller does not want kept is replaced', () => {
  const old = card('a');
  const app = new Node('DIV', {}, old);
  const next = card('a');
  patchChildren(app, [next], () => false);
  assert.deepEqual(app.childNodes, [next]);
});
