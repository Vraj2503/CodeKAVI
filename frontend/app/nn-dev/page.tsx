import { notFound } from "next/navigation";
import { NNSceneSvg } from "@/components/nn/NNSceneSvg";
import nanogpt from "@/lib/nn/__fixtures__/bench/nanogpt.json";
import resnet18 from "@/lib/nn/__fixtures__/bench/resnet18.json";
import nanogptAnswers from "@/lib/nn/__fixtures__/pytorch/nanogpt.json";
import resnet18Answers from "@/lib/nn/__fixtures__/pytorch/resnet18.json";
import { compare, type Answers } from "@/lib/nn/compare";
import { evaluate } from "@/lib/nn/engine";
import { figure } from "@/lib/nn/figure";
import type { NNModel } from "@/lib/nn/ir";

const MODELS = [
  { source: "nanoGPT, model.py", record: nanogpt, answers: nanogptAnswers },
  { source: "torchvision, resnet.py", record: resnet18, answers: resnet18Answers },
] as unknown as { source: string; record: NNModel; answers: Answers }[];

/**
 * The neural-network figures the app draws, from the extractor's records for
 * two known models, at print size, with how each compares to PyTorch.
 * Development only. Add ?gray to see them as a black-and-white printer would.
 */
export default async function NNDevPage({ searchParams }: { searchParams: Promise<{ gray?: string }> }) {
  if (process.env.NODE_ENV === "production") notFound();
  const gray = (await searchParams).gray !== undefined;
  const figures = await Promise.all(
    MODELS.map(async ({ source, record, answers }) => ({
      source,
      scene: await figure(record),
      checks: compare(evaluate(record), answers),
      torch: answers.torch,
    })),
  );
  return (
    <main style={{ background: "#fff", color: "#1b1e23", minHeight: "100vh", padding: "24px 32px", colorScheme: "light" }}>
      <h1 style={{ fontSize: 20, fontWeight: 600 }}>Neural network figures</h1>
      {figures.map(({ source, scene, checks, torch }) => (
        <section key={source} style={{ marginTop: 28 }}>
          <h2 style={{ fontSize: 14, marginBottom: 8 }}>Read from {source}</h2>
          <div style={{ width: "max-content", border: "1px solid #c4c9d0", filter: gray ? "grayscale(1)" : undefined }}>
            <NNSceneSvg scene={scene} />
          </div>
          <table style={{ marginTop: 10, fontSize: 13 }}>
            <caption style={{ textAlign: "left", paddingBottom: 4 }}>Compared with PyTorch {torch}</caption>
            <tbody>
              {checks.map((c) => (
                <tr key={c.what}>
                  <th scope="row" style={{ textAlign: "left", fontWeight: 400, paddingRight: 24 }}>{c.what}</th>
                  <td style={{ textAlign: "right", fontVariantNumeric: "tabular-nums", paddingRight: 24 }}>
                    {c.matched.toLocaleString("en-US")} of {c.expected.toLocaleString("en-US")}
                  </td>
                  <td>{c.problems.length ? `${c.problems.length} differ` : "match"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      ))}
    </main>
  );
}
