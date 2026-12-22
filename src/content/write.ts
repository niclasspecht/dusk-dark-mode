/**
 * Marks on the page's elements (attributes, inline variables) are written
 * right before the browser draws the next frame, all together. It then
 * recalculates their styles once, as part of that frame, instead of whenever
 * another part of Dusk happens to read a style in between.
 */

let queue: (() => void)[] = [];

export function write(fn: () => void): void {
  queue.push(fn);
  if (queue.length > 1) return;
  let done = false;
  const run = () => {
    if (done) return;
    done = true;
    const list = queue;
    queue = [];
    for (const f of list) f();
  };
  requestAnimationFrame(run);
  setTimeout(run, 100); // no frames in background tabs
}
