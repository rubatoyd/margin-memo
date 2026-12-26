// src/webview/memoList.ts — the top row of the list of memos, the same in every preview.

import { tr } from '../core/l10n.js';

/** How many memos there are, and for Markdown the button that copies them all as one prompt. */
export function memoListHead(count: number, copy?: () => void): HTMLElement {
  const el = document.createElement('div');
  el.className = 'memo-list-head';
  const n = document.createElement('span');
  n.textContent = tr(`${count} ${count === 1 ? 'memo' : 'memos'}`, `메모 ${count}개`);
  el.append(n);
  if (!copy) return el;
  const b = document.createElement('button');
  b.type = 'button';
  b.id = 'memo-copy';
  b.textContent = tr('Copy all', '모두 복사');
  b.title = tr("Copy this file's memos as one prompt", '이 파일의 메모를 지시문 하나로 복사합니다');
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', copy);
  el.append(b);
  return el;
}
