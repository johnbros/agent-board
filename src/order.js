// Pure ordering rules. No database here, so they are easy to test.

/**
 * Merge an agent's desired order with the items the human has pinned.
 *
 * The rule: the human's placement wins. A pinned item stays at the
 * position the human last saw it at (clamped to the list length), and the
 * agent's order fills every other slot.
 *
 * @param {{id: any, index: number}[]} pinned  pinned items and their current index
 * @param {any[]} others  every other open item id, in the agent's order
 * @returns {any[]} the final order of ids
 */
export function mergeOrder(pinned, others) {
  const total = pinned.length + others.length;
  const slots = new Array(total).fill(undefined);
  const sorted = [...pinned].sort((a, b) => a.index - b.index);
  let prev = -1;
  sorted.forEach((p, k) => {
    // Leave room for the pins still to come, and keep pins in their order.
    const roomLeft = total - (sorted.length - k);
    const i = Math.max(prev + 1, Math.min(Math.max(0, p.index), roomLeft));
    slots[i] = p.id;
    prev = i;
  });
  let next = 0;
  for (let i = 0; i < total; i++) {
    if (slots[i] === undefined) slots[i] = others[next++];
  }
  return slots;
}

/**
 * Move one id to a new index in a list, returning a new list.
 * @param {any[]} ids
 * @param {any} id
 * @param {number} to
 */
export function moveTo(ids, id, to) {
  const rest = ids.filter((x) => x !== id);
  const at = Math.min(Math.max(0, to), rest.length);
  rest.splice(at, 0, id);
  return rest;
}
