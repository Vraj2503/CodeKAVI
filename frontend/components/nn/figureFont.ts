/** The figures' typeface as CSS that carries its own files, for a figure saved on its own. */
const FACES: [weight: number, url: URL][] = [
  [400, new URL("../../lib/nn/font/SourceSerif4Caption-Regular.ttf.woff2", import.meta.url)],
  [600, new URL("../../lib/nn/font/SourceSerif4Caption-Semibold.ttf.woff2", import.meta.url)],
];

export async function figureFont(): Promise<string> {
  const rules = FACES.map(async ([weight, url]) => {
    const response = await fetch(url);
    if (!response.ok) throw new Error("Couldn't load the figure's font");
    const blob = await response.blob();
    const data = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(reader.result as string);
      reader.onerror = () => reject(new Error("Couldn't read the figure's font"));
      reader.readAsDataURL(blob);
    });
    return `@font-face{font-family:"Source Serif 4";font-weight:${weight};src:url("${data}") format("woff2")}`;
  });
  return (await Promise.all(rules)).join("");
}
