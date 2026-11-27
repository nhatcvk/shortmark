// Records ground truth: the rectangle of every [data-t] element, every text run and every control (CSS px).
window.addEventListener('load', () => {
  const r = (b) => [b.x, b.y, b.width, b.height].map((v) => Math.round(v * 100) / 100);
  const targets = {};
  document.querySelectorAll('[data-t]').forEach((el) => (targets[el.dataset.t] = r(el.getBoundingClientRect())));
  const texts = [];
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  let node;
  while ((node = walker.nextNode())) {
    if (!node.textContent.trim() || node.parentElement.closest('script,style')) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const b of range.getClientRects()) if (b.width > 0 && b.height > 0) texts.push({ t: node.textContent.trim().slice(0, 40), box: r(b) });
  }
  const controls = [...document.querySelectorAll('input,select,textarea,button,.btn,.ctl')].map((el) => r(el.getBoundingClientRect())).filter((b) => b[2] > 0);
  const out = document.createElement('script');
  out.type = 'application/json';
  out.id = '__rects';
  out.textContent = JSON.stringify({ dpr: devicePixelRatio, vw: innerWidth, vh: innerHeight, targets, texts, controls });
  document.body.appendChild(out);
});
