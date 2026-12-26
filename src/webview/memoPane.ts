// src/webview/memoPane.ts — the memo column can be closed and resized; both are kept for all previews.

import { tr } from '../core/l10n.js';
import { memoWidth, MAX, MIN } from '../core/memoWidth.js';

const CLOSED = 'no-pane';

export function memoPane(host: { postMessage(m: unknown): void }, changed: () => void): { isOpen(): boolean; open(): void; toggle(): void } {
  const isOpen = (): boolean => !document.body.classList.contains(CLOSED);
  const label = (): void => {
    const b = document.getElementById('memo-pane-btn');
    if (!b) return;
    const text = isOpen() ? tr('Hide memos', '메모 창 닫기') : tr('Show memos', '메모 창 열기');
    if (!b.querySelector('svg')) b.textContent = text;
    b.title = `${text} (Ctrl+Alt+B)`;
    b.setAttribute('aria-label', text);
    b.setAttribute('aria-pressed', String(isOpen()));
  };
  const set = (open: boolean): void => {
    if (open === isOpen()) return;
    document.body.classList.toggle(CLOSED, !open);
    label();
    host.postMessage({ type: 'pane', open });
    changed();
  };
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.altKey && e.code === 'KeyB') { e.preventDefault(); e.stopPropagation(); set(!isOpen()); }
  }, true);
  const gutter = document.getElementById('gutter');
  if (gutter) gutter.appendChild(grip(gutter, host, changed));
  label();
  return { isOpen, open: () => set(true), toggle: () => set(!isOpen()) };
}

/** The edge of the memo column: drag it, use the arrow keys on it, or double-click for the default. */
function grip(gutter: HTMLElement, host: { postMessage(m: unknown): void }, changed: () => void): HTMLElement {
  const el = document.createElement('div');
  el.id = 'memo-grip';
  el.tabIndex = 0;
  el.setAttribute('role', 'separator');
  el.setAttribute('aria-orientation', 'vertical');
  el.title = tr('Drag to resize. Double-click for the default width.', '끌어서 너비를 조절합니다. 두 번 누르면 기본 너비로 돌아갑니다.');
  el.setAttribute('aria-label', tr('Width of the memo column', '메모 창 너비'));
  const full = (): number => (gutter.parentElement as HTMLElement).clientWidth || 1;
  let percent: number | null = null;
  const show = (px: number): void => {
    percent = Math.round(Math.min(MAX, Math.max(100 * MIN / full(), 100 * px / full())) * 10) / 10;
    document.body.style.setProperty('--memo-w', memoWidth(percent));
  };
  const keep = (): void => { host.postMessage({ type: 'pane', width: percent }); changed(); };
  el.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    el.setPointerCapture(e.pointerId);
    el.classList.add('dragging');
    const right = gutter.getBoundingClientRect().right;
    const off = gutter.getBoundingClientRect().left - e.clientX;
    let moved = false;
    const move = (m: PointerEvent): void => { moved = true; show(right - m.clientX - off); };
    const end = (): void => {
      el.removeEventListener('pointermove', move);
      el.removeEventListener('pointerup', end);
      el.removeEventListener('pointercancel', end);
      el.classList.remove('dragging');
      if (moved) keep();
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('pointerup', end);
    el.addEventListener('pointercancel', end);
  });
  el.addEventListener('dblclick', (e) => {
    e.stopPropagation();
    percent = null;
    document.body.style.removeProperty('--memo-w');
    keep();
  });
  el.addEventListener('keydown', (e) => {
    const step = e.key === 'ArrowLeft' ? 20 : e.key === 'ArrowRight' ? -20 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    show(gutter.getBoundingClientRect().width + step);
    keep();
  });
  return el;
}
