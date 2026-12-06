/** A quantified group with another quantifier or a choice inside it ("(a+)+", "(\\w|\\d)*"), or a
 *  back-reference: the shapes that can take exponential time on a non-matching line. */
export function riskyRegex(src: string): boolean {
  if (/\\[1-9]|\\k</.test(src)) return true;
  const quantifiedGroup = /\)(?:[*+]|\{\d*,?\d*\})/.test(src);
  const inner = /[*+|]|\{\d*,\d*\}/.test(src.replace(/\)(?:[*+?]|\{\d*,?\d*\})\??/g, ")"));
  return quantifiedGroup && inner;
}
