/**
 * The neural-network record, as the extractor writes it.
 *
 * Mirrors backend/rune/nn/ir.py, which documents each field. Whatever is
 * missing or default is left out of the JSON, so most fields are optional.
 */

export type Provenance =
  | "code"
  | "config"
  | "default"
  | "computed"
  | "inferred"
  | "unknown";

export type Expr =
  | number
  | boolean
  | string
  | null
  | { sym: string }
  | { op: string; args: Expr[] }
  | { dim: [tensor: string, axis: number] }
  | { dims: [tensor: string, start: number, stop: number | null] };

export interface CodeRef {
  file: string;
  line: number;
  end_line?: number;
}

export interface Val {
  v?: unknown;
  src: Provenance;
  text?: string;
  expr?: Expr | Expr[];
  at?: CodeRef;
  candidates?: unknown[];
}

export type Category =
  | "conv"
  | "pool"
  | "norm"
  | "act"
  | "dense"
  | "attention"
  | "embedding"
  | "recurrent"
  | "dropout"
  | "reshape"
  | "math"
  | "merge"
  | "source"
  | "param"
  | "container"
  | "unknown";

export interface Edge {
  src: string;
  dst: string;
  src_port?: number;
  dst_port?: number;
  residual?: boolean;
}

export interface Node {
  id: string;
  kind: "module" | "layer" | "op" | "param" | "buffer";
  category: Category;
  op?: string;
  cls?: string;
  role?: "attention" | "mlp" | "block";
  role_basis?: string;
  args?: Record<string, Val>;
  shape?: Val[];
  children?: string[];
  flow?: Edge[];
  repeat?: { count: Val; names: string[] };
  code?: CodeRef;
  call?: string;
  notes?: string[];
}

export interface InputSpec {
  name: string;
  shape?: Val[];
  layout: "NCHW" | "NL" | "NC" | "unknown";
  dtype: "float" | "long" | "unknown";
  basis: string;
}

export interface NNModel {
  ir_version: 2;
  id: string;
  name: string;
  framework: "torch";
  configuration: { label: string; call?: string; code?: CodeRef };
  nodes: Record<string, Node>;
  ties: string[][];
  symbols: Record<
    string,
    {
      label: string;
      group: "config" | "arg" | "input";
      editable: boolean;
      value: Val;
    }
  >;
  inputs: InputSpec[];
  family: {
    value: "transformer" | "convnet" | "recurrent" | "mlp" | "unknown";
    basis: string;
  };
  /** Why this may not be the whole model. Empty when it was read in full. */
  gaps: string[];
}
