/** linkedom parsing shared by the fetch and search pipelines. */

import { parseHTML } from "linkedom";

/** Writable view of the document properties defuddle reads but linkedom omits. */
type ShimmedDocument = {
    styleSheets: StyleSheetList;
    URL: string;
    defaultView: Window & {
        getComputedStyle: (elt: Element, pseudoElt?: string | null) => CSSStyleDeclaration;
    };
};

/**
 * Shim the DOM surface `defuddle/node` reads but linkedom does not implement,
 * mirroring defuddle's own `utils/linkedom-compat`.
 */
export function parseLinkedomHTML(html: string, url?: string): Document {
    const { document } = parseHTML(html);
    const shimmed = document as ShimmedDocument;

    shimmed.styleSheets ??= [] as unknown as StyleSheetList;
    shimmed.defaultView.getComputedStyle ??= (() => ({
        display: "",
    })) as unknown as ShimmedDocument["defaultView"]["getComputedStyle"];

    if (url) {
        shimmed.URL = url;
    }

    return document;
}
