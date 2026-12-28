import type { Ref } from "react";
import { FONT, INK, line, WIDTH, type Mark, type Scene } from "@/lib/nn/scene";
import "./figure.css";

function Marks({ marks }: { marks: Mark[] }) {
  return marks.map((m, i) =>
    m.kind === "text" ? (
      <text key={i} x={m.x.toFixed(2)} y={m.y.toFixed(2)} fontSize={m.size} fontWeight={m.weight} textAnchor={m.anchor} fill={m.fill}>
        {m.text}
      </text>
    ) : (
      <path
        key={i}
        d={m.d}
        fill={m.fill ?? "none"}
        stroke={m.stroke}
        strokeWidth={m.width}
        strokeDasharray={m.dash}
        strokeLinejoin="round"
        opacity={m.opacity}
        data-part={m.part}
      />
    ),
  );
}

/**
 * A figure of a neural network, at the size it prints: 7 inches wide.
 *
 * It holds everything it needs but the font, so the same markup serves the
 * page and a saved file. `data-part` names the step each shape stands for;
 * __tests__/figures.test.tsx reads the figure back by it.
 */
export function NNSceneSvg({ scene, ref }: { scene: Scene; ref?: Ref<SVGSVGElement> }) {
  const arrow = `arrow-${scene.title.replace(/\W+/g, "-")}`;
  return (
    <svg
      ref={ref}
      xmlns="http://www.w3.org/2000/svg"
      width="7in"
      viewBox={`0 0 ${WIDTH} ${scene.height}`}
      role="img"
      aria-label={`${scene.title}. ${scene.about}`}
      fontFamily={FONT}
    >
      <defs>
        <marker id={arrow} viewBox="0 0 6 6" refX="5.4" refY="3" markerWidth="4.6" markerHeight="4.6" markerUnits="userSpaceOnUse" orient="auto">
          <path d="M0 0.4L6 3L0 5.6Z" fill={INK.quiet} />
        </marker>
      </defs>
      <rect width={WIDTH} height={scene.height} fill={INK.paper} />
      <g>
        <Marks marks={scene.around} />
      </g>
      <g fill="none" stroke={INK.quiet} strokeWidth={0.8}>
        {scene.wires.map((w, i) => (
          <path key={i} data-wire={w.residual ? "residual" : "main"} d={line(w.points)} markerEnd={w.arrow ? `url(#${arrow})` : undefined} />
        ))}
      </g>
      {scene.items.map((item) => (
        <g key={item.id} data-item={item.id} aria-label={item.label}>
          <Marks marks={item.marks} />
        </g>
      ))}
    </svg>
  );
}
