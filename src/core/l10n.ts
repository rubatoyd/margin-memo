// src/core/l10n.ts
// Two interface languages: Korean when VS Code runs in Korean, English otherwise.
// Both texts sit side by side at the place of use, so neither can go missing.
// Zero vscode imports: used by the extension host and by the webview.

let _korean = false;

/** `code` is a language tag such as `vscode.env.language` or `<html lang>`. */
export function setLanguage(code: string | undefined): void {
  _korean = /^ko\b/i.test(code ?? '');
}

export function tr(en: string, ko: string): string {
  return _korean ? ko : en;
}
