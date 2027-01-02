const keptIn = (node) => (node.nodeType === 1 ? [node, ...node.querySelectorAll('[data-keep]')].filter((each) => each.dataset.keep) : []);

function copyAttributes(from, to) {
  const names = [...from.attributes].map(({ name }) => name);
  for (const { name } of [...to.attributes]) if (!names.includes(name)) to.removeAttribute(name);
  for (const { name, value } of [...from.attributes]) to.setAttribute(name, value);
}

/**
 * Makes `nextNodes` the children of `parent`, like replaceChildren, but leaves nodes with the same
 * `data-keep` key where they are: an iframe that is detached, even for a moment, loads again.
 * The elements around a kept node stay too and get only their attributes, so they must not have listeners.
 */
export function patchChildren(parent, nextNodes, canKeep = () => true) {
  const holders = new Map();
  for (const child of [...parent.childNodes]) {
    for (const node of keptIn(child)) if (canKeep(node)) holders.set(node.dataset.keep, child);
  }
  let cursor = parent.firstChild;
  const drop = () => {
    const gone = cursor;
    cursor = gone.nextSibling;
    for (const [key, holder] of holders) if (holder === gone) holders.delete(key);
    gone.remove();
  };
  for (const next of nextNodes) {
    const holder = keptIn(next).map((node) => holders.get(node.dataset.keep)).find(Boolean);
    if (!holder) {
      parent.insertBefore(next, cursor);
      continue;
    }
    while (cursor !== holder) drop();
    if (!holder.dataset.keep) {
      copyAttributes(next, holder);
      patchChildren(holder, [...next.childNodes], canKeep);
    }
    cursor = holder.nextSibling;
    for (const [key, used] of holders) if (used === holder) holders.delete(key);
  }
  while (cursor) drop();
}
