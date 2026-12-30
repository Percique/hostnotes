import type { MarkdownConfig } from '@lezer/markdown';
import { tags as t } from '@lezer/highlight';

const EQ = 61;
const highlightDelim = { resolve: 'Highlight', mark: 'HighlightMark' };

/** Custom Markdown extensions: [[wikilinks]] and ==highlights==. */
export const notesSyntax: MarkdownConfig = {
  defineNodes: [
    { name: 'WikiLink' },
    { name: 'Highlight' },
    { name: 'HighlightMark', style: t.processingInstruction },
  ],
  parseInline: [
    {
      name: 'WikiLink',
      before: 'Link',
      parse(cx, next, pos) {
        if (next !== 91 || cx.char(pos + 1) !== 91) return -1;
        const m = /^\[\[[^\]\n]+\]\]/.exec(cx.slice(pos, cx.end));
        return m ? cx.addElement(cx.elt('WikiLink', pos, pos + m[0].length)) : -1;
      },
    },
    {
      name: 'Highlight',
      parse(cx, next, pos) {
        if (next !== EQ || cx.char(pos + 1) !== EQ || cx.char(pos + 2) === EQ) return -1;
        const before = pos > cx.offset ? cx.char(pos - 1) : 32;
        const after = cx.char(pos + 2);
        const space = (c: number) => c < 0 || /\s/.test(String.fromCharCode(c));
        return cx.addDelimiter(highlightDelim, pos, pos + 2, !space(after), !space(before));
      },
    },
  ],
};
