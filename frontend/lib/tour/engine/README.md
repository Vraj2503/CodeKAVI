# Tour scene engine

`index.ts` exports the scene builders and the SVG renderer. The renderer owns the DOM below its host. Give the host a measured width and height, and call `destroy()` when the view unmounts. Use `attachMinimap()` to add a minimap and keep its returned cleanup function.

- `systemSpec()` and `stageSpec()` adapt the Tour model for `showMap()`. After layout, use `setVisuals()`, `setFlows()` and `focus()` to update the map for the current stop.
- `buildCallsModel()` indexes the call artifact. `buildStreetModel()`, `buildStandsModel()` and `buildRippleModel()` create the scenes passed to `showDepth()`. `carryStep()` keeps a street's current block in view when the layout changes.
- `on("select", handler)` reports the chosen map entity or depth block. `on("hover", handler)` and `on("open", handler)` support map highlighting and opening a stage. Each subscription returns an unsubscribe function.

The engine observes its host for size changes and follows the operating system's reduced-motion preference. [scene.css](../../../components/tour/scene.css) contains the map and depth scene styles.
