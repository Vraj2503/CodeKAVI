"use client";
import { memo } from "react";
import type { NodeProps } from "@xyflow/react";
import type { RFNode } from "../model";
import { highlightToStyle, nodeBorderColor } from "../theming";
import { DetailToggleHint, NodeHandles } from "./shared";

export const TransformNode = memo(function TransformNode(props: NodeProps<RFNode>) {
  const { flow, highlight } = props.data;
  const w = 160, h = 46;
  return (
    <div className="relative" style={highlightToStyle(highlight)}>
      <NodeHandles />
      <DetailToggleHint count={props.data.detailCount} expanded={props.data.expanded} />
      <svg width={w} height={h} style={{ display: "block" }}>
        <rect
          x={0}
          y={0}
          width={w}
          height={h}
          rx={h / 2}
          ry={h / 2}
          fill="hsl(var(--card))"
          stroke={nodeBorderColor("transform")}
          strokeWidth={2}
        />
        <text
          x={w / 2}
          y={h / 2 + 4}
          textAnchor="middle"
          fontSize="11"
          fill="hsl(var(--foreground))"
          fontWeight={500}
        >
          {flow.label}
        </text>
      </svg>
    </div>
  );
});
