// Runs inside draw.html: turns Mermaid text into an SVG text and sends it back to the page.
const COLOURS = {
  light: { primaryColor: "#dcecea", primaryTextColor: "#17211e", primaryBorderColor: "#0f766e", lineColor: "#5a6964", secondaryColor: "#f3ead6", tertiaryColor: "#f4f6f5", background: "#ffffff" },
  dark: { primaryColor: "#20332f", primaryTextColor: "#e4ebe8", primaryBorderColor: "#4cc2b4", lineColor: "#97a6a1", secondaryColor: "#3a3222", tertiaryColor: "#1e2523", background: "#191f1d", darkMode: true },
};

async function draw({ id, source, theme }) {
  try {
    globalThis.mermaid.initialize({ startOnLoad: false, securityLevel: "strict", htmlLabels: false, suppressErrorRendering: true, theme: "base",
      themeVariables: { ...COLOURS[theme], fontFamily: "system-ui, sans-serif", fontSize: "14px" } });
    const { svg } = await globalThis.mermaid.render(`d${id}`, source);
    // An image needs strict XML and a size of its own.
    const node = new DOMParser().parseFromString(svg, "text/html").querySelector("svg");
    const [, , width, height] = node.getAttribute("viewBox").split(/[\s,]+/).map(Number);
    node.setAttribute("width", Math.ceil(width));
    node.setAttribute("height", Math.ceil(height));
    return { id, svg: new XMLSerializer().serializeToString(node), width: Math.ceil(width), height: Math.ceil(height) };
  } catch (error) {
    return { id, error: String(error?.message ?? error).slice(0, 400) };
  }
}

let last = Promise.resolve(); // Mermaid has one configuration for all, so one diagram at a time.
addEventListener("message", (event) => {
  if (event.source !== parent || event.origin !== location.origin) return;
  last = last.then(() => draw(event.data)).then((answer) => parent.postMessage(answer, location.origin));
});
parent.postMessage({ ready: true }, location.origin);
