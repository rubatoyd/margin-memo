// pdf_viewer.mjs takes the library from a global when it is evaluated, so this
// module has to be imported before it.
import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
(globalThis as unknown as { pdfjsLib: unknown }).pdfjsLib = pdfjsLib;
