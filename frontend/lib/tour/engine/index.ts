/**
 * The tour scene engine's public surface. See README.md in this folder.
 * Safe to import during SSR: nothing here touches the DOM until `createTourEngine()` runs.
 */
export type * from "./types";

export { createTourEngine } from "./engine";

export {
  buildCallsModel,
  buildStreetModel,
  buildStandsModel,
  buildRippleModel,
  planOrder,
  carryStep,
  standsData,
  callText,
  tagText,
  STREET_PLAY_MS,
  STREET_PLAY_MS_REDUCED,
  STANDS_FLOORS,
} from "./street/model";

export { systemSpec, stageSpec, langOf, stageBlockHeight, fileBlockHeight } from "./specs";

export { GLYPHS, SCENE_GLYPHS, type GlyphName } from "./glyphs";

export { setTextMeasurer, fontsReady, type TextMeasurer, type FontKind } from "./text";
