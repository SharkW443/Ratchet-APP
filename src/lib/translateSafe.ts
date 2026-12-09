// Browser translation (Chrome's built-in Google Translate and others) replaces the page's text
// nodes with its own <font> elements. React still holds the original nodes, so when it later
// removes one, or inserts next to one, the browser throws ("Failed to execute 'removeChild' on
// 'Node'") and the whole page crashes. Skipping those two calls when the node has moved keeps the
// page working while it is translated (facebook/react#11538). Imported before React renders.
if (typeof Node === 'function' && Node.prototype) {
  const removeChild = Node.prototype.removeChild
  Node.prototype.removeChild = function <T extends Node>(this: Node, child: T): T {
    if (child.parentNode !== this) return child
    return removeChild.call(this, child) as T
  }
  const insertBefore = Node.prototype.insertBefore
  Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, ref: Node | null): T {
    if (ref && ref.parentNode !== this) return node
    return insertBefore.call(this, node, ref) as T
  }
}

export {}
