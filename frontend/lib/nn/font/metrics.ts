/**
 * How wide the figure font's characters are, in thousandths of the font size.
 *
 * Read off the two files in ./font (Source Serif 4, the cut for small sizes),
 * so a figure is laid out the same on the server, in the browser and in tests,
 * without a page to measure in. Kerning only ever makes text a little narrower.
 */
const CHARS = " !\"#$%&'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~×·→–—√≥…";
const REGULAR = [240, 288, 406, 524, 536, 984, 736, 180, 384, 384, 477, 538, 304, 328, 304, 351, 558, 558, 558, 558, 558, 558, 558, 558, 558, 558, 304, 304, 538, 538, 538, 412, 832, 760, 676, 692, 768, 672, 644, 764, 840, 380, 388, 752, 640, 968, 800, 768, 652, 768, 728, 576, 660, 788, 744, 1048, 696, 700, 620, 350, 351, 350, 537, 516, 400, 572, 660, 552, 660, 556, 383, 596, 680, 360, 328, 640, 360, 1008, 680, 608, 660, 644, 488, 496, 392, 672, 652, 908, 612, 660, 524, 374, 288, 374, 538, 538, 304, 700, 516, 816, 560, 538, 832];
const SEMIBOLD = [232, 312, 447, 543, 557, 1016, 757, 205, 410, 410, 482, 558, 313, 345, 313, 371, 575, 575, 575, 575, 575, 575, 575, 575, 575, 575, 313, 313, 558, 558, 558, 428, 873, 755, 697, 699, 781, 669, 640, 771, 840, 395, 404, 770, 644, 961, 783, 779, 673, 779, 749, 594, 682, 785, 744, 1068, 705, 704, 627, 378, 371, 378, 558, 531, 400, 589, 668, 555, 667, 564, 391, 616, 691, 365, 335, 660, 364, 1019, 693, 623, 668, 656, 507, 507, 396, 685, 647, 924, 631, 661, 535, 389, 302, 389, 558, 558, 313, 700, 531, 831, 573, 558, 873];

const widths = (row: number[]) => new Map([...CHARS].map((c, i) => [c, row[i] / 1000]));
const FACES = { 400: widths(REGULAR), 600: widths(SEMIBOLD) };

/** The width of a line of text. A character the table lacks counts as a wide one. */
export function textWidth(text: string, size: number, weight: 400 | 600 = 400): number {
  let em = 0;
  for (const c of text) em += FACES[weight].get(c) ?? 0.9;
  return em * size;
}
