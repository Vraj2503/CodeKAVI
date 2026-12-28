// @vitest-environment node
import { describe, expect, it } from "vitest";
import format from "../__fixtures__/format.json";
import type { Category, CodeRef, Edge, InputSpec, NNModel, Node, Provenance, Val } from "../ir";

/**
 * The types in ../ir.ts, spelled out so they can be compared with the backend's
 * format. TypeScript rejects a list that isn't exactly the type's own keys, and
 * the test rejects one that isn't exactly the backend's.
 */
type Keys<T extends PropertyKey> = Record<T, true>;
const FIELDS = {
  NNModel: { ir_version: true, id: true, name: true, framework: true, configuration: true, nodes: true, ties: true, symbols: true, inputs: true, family: true, gaps: true } satisfies Keys<keyof NNModel>,
  Node: { id: true, kind: true, category: true, op: true, cls: true, role: true, role_basis: true, args: true, shape: true, children: true, flow: true, repeat: true, code: true, call: true, notes: true } satisfies Keys<keyof Node>,
  Edge: { src: true, dst: true, src_port: true, dst_port: true, residual: true } satisfies Keys<keyof Edge>,
  Val: { v: true, src: true, text: true, expr: true, at: true, candidates: true } satisfies Keys<keyof Val>,
  CodeRef: { file: true, line: true, end_line: true } satisfies Keys<keyof CodeRef>,
  InputSpec: { name: true, shape: true, layout: true, dtype: true, basis: true } satisfies Keys<keyof InputSpec>,
  Repeat: { count: true, names: true } satisfies Keys<keyof NonNullable<Node["repeat"]>>,
  Symbol: { label: true, group: true, editable: true, value: true } satisfies Keys<keyof NNModel["symbols"][string]>,
  Family: { value: true, basis: true } satisfies Keys<keyof NNModel["family"]>,
  Configuration: { label: true, call: true, code: true } satisfies Keys<keyof NNModel["configuration"]>,
};
const CHOICES = {
  category: { conv: true, pool: true, norm: true, act: true, dense: true, attention: true, embedding: true, recurrent: true, dropout: true, reshape: true, math: true, merge: true, source: true, param: true, container: true, unknown: true } satisfies Keys<Category>,
  kind: { module: true, layer: true, op: true, param: true, buffer: true } satisfies Keys<Node["kind"]>,
  src: { code: true, config: true, default: true, computed: true, inferred: true, unknown: true } satisfies Keys<Provenance>,
  layout: { NCHW: true, NL: true, NC: true, unknown: true } satisfies Keys<InputSpec["layout"]>,
  family: { transformer: true, convnet: true, recurrent: true, mlp: true, unknown: true } satisfies Keys<NNModel["family"]["value"]>,
};

const parts = format.$defs as Record<string, { properties: Record<string, unknown> }>;
const listed = (o: object) => Object.keys(o).sort();
const choices = (part: string, field: string) => [...(parts[part].properties[field] as { enum: string[] }).enum].sort();

describe("the record's format is the backend's", () => {
  it.each(Object.keys(FIELDS) as (keyof typeof FIELDS)[])("%s has the same fields", (name) => {
    const theirs = name === "NNModel" ? format.properties : parts[name].properties;
    expect(listed(FIELDS[name])).toEqual(listed(theirs));
  });

  it("has the same choices", () => {
    expect(listed(CHOICES.category)).toEqual(choices("Node", "category"));
    expect(listed(CHOICES.kind)).toEqual(choices("Node", "kind"));
    expect(listed(CHOICES.src)).toEqual(choices("Val", "src"));
    expect(listed(CHOICES.layout)).toEqual(choices("InputSpec", "layout"));
    expect(listed(CHOICES.family)).toEqual(choices("Family", "value"));
  });

  it("covers every part the backend has", () => {
    expect(listed(FIELDS).filter((n) => n !== "NNModel")).toEqual(listed(parts));
  });
});
