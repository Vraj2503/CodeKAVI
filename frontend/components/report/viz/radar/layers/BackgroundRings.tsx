"use client";

import React from "react";
import { edgeVar, inkDimVar } from "@/lib/viz/tokens";
import type { RadarTier } from "../types";

interface BackgroundRingsProps {
  tiers: RadarTier[];
  instrument?: boolean;
}

export const BackgroundRings = React.memo(function BackgroundRings({
  tiers,
  instrument = false,
}: BackgroundRingsProps) {
  // Generate 8 spoke lines
  const spokes = Array.from({ length: 8 }).map((_, i) => {
    const angle = (i * 45 * Math.PI) / 180;
    return {
      x2: 520 * Math.cos(angle),
      y2: 520 * Math.sin(angle),
    };
  });

  return (
    <g className="radar-background">
      {instrument && (
        <g aria-hidden="true" pointerEvents="none">
          <circle r={516} fill="hsl(var(--viz-surface))" stroke={edgeVar()} strokeWidth={1.5} />
          {tiers.slice().sort((a, b) => b.radius - a.radius).map(tier => (
            <g key={tier.level}>
              <circle r={tier.radius} fill="hsl(var(--viz-surface))" />
              <circle r={tier.radius} fill={tier.color} fillOpacity={0.09} />
            </g>
          ))}
          {Array.from({ length: 72 }, (_, index) => (
            <line key={index} transform={`rotate(${index * 5})`}
              x1={0} x2={0} y1={-515} y2={index % 6 === 0 ? -501 : -510}
              stroke={index % 6 === 0 ? "hsl(var(--signal))" : edgeVar()} strokeWidth={2} />
          ))}
        </g>
      )}
      {/* Spoke lines */}
      <g stroke={edgeVar()} strokeWidth={1} opacity={0.3}>
        {spokes.map((spoke, i) => (
          <line key={`spoke-${i}`} x1={0} y1={0} x2={spoke.x2} y2={spoke.y2} />
        ))}
      </g>

      {/* Rings and Labels */}
      {tiers.map((tier, i) => (
        <g key={`ring-${i}`}>
          <circle
            cx={0}
            cy={0}
            r={tier.radius}
            fill="none"
            stroke={instrument ? tier.color : edgeVar()}
            strokeWidth={1}
            strokeDasharray={instrument ? undefined : "4 4"}
          />
          <text
            x={0}
            y={-tier.radius - 8}
            fill={inkDimVar()}
            fontSize={11}
            textAnchor="middle"
            paintOrder="stroke fill"
            stroke="hsl(var(--viz-surface))"
            strokeWidth={4}
            strokeLinejoin="round"
          >
            {tier.name}
          </text>
        </g>
      ))}
    </g>
  );
});
