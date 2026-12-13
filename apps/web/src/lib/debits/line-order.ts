/**
 * A fixed order for a rental's lines by their IDs: their place among the
 * lines (oldest first), and for one not among them, after them all by its
 * ID. Whatever is worked out from the facts keeps to it, never to the order
 * the database happened to return rows in, so the same facts always read
 * the same (docs/plans/phase-4-slice-6.md, step 6a). It matters once one
 * charge is paid by two debits: the money that came in first counts first.
 */
export function lineOrderOf(
  lines: readonly { id: string }[],
): (firstId: string, secondId: string) => number {
  const position = new Map(lines.map((line, index) => [line.id, index]));
  const placeOf = (lineId: string): number => position.get(lineId) ?? lines.length;
  return (firstId, secondId) =>
    placeOf(firstId) - placeOf(secondId) || (firstId < secondId ? -1 : firstId > secondId ? 1 : 0);
}
