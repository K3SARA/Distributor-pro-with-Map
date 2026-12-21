/**
 * Makes text safe to put inside HTML built as a string (map pins, print slips).
 * Names of shops, products and drivers are typed by users; without this a name such as
 * <img src=x onerror=...> would run as code in whoever opens the page.
 */
export function esc(value: unknown): string {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));
}

/**
 * Writes a printable page into a window opened with window.open('') and prints it.
 * Printing is started from here, not by a <script> inside the page, because the app's
 * content policy (which the blank window inherits) does not allow inline scripts.
 */
export function writeAndPrint(win: Window, html: string): void {
  win.document.open();
  win.document.write(html);
  win.document.close();
  const go = () => {
    win.focus();
    win.print();
  };
  if (win.document.readyState === 'complete') setTimeout(go, 100);
  else win.addEventListener('load', () => setTimeout(go, 100), { once: true });
}
