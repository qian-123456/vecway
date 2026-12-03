/** Serialize Mermaid's strict-mode output as an SVG *image*, never as inline markup.
 * Mermaid returns an HTML serialization: e.g. a label's `<br>` is not standalone XML. */
export function serializeMermaidSvg(markup: string): string {
	const template = document.createElement("template");
	template.innerHTML = markup;
	const svg = template.content.firstElementChild;
	if (svg?.localName !== "svg" || svg.namespaceURI !== "http://www.w3.org/2000/svg") {
		throw new Error("Mermaid did not return an SVG diagram");
	}
	// HTML parses an XHTML label's explicit xmlns as an ordinary attribute.
	// Let XMLSerializer declare its namespace instead of emitting xmlns twice.
	for (const label of svg.querySelectorAll("foreignObject [xmlns]")) {
		if (label.getAttributeNS(null, "xmlns") === label.namespaceURI) label.removeAttributeNS(null, "xmlns");
	}
	return new XMLSerializer().serializeToString(svg);
}

/** Intrinsic size for the image element (Mermaid emits width="100%"). */
export function svgViewBoxSize(svg: string): { width: number; height: number } | null {
	const m = /viewBox="\s*[-\d.e+]+[ ,]+[-\d.e+]+[ ,]+([\d.e+-]+)[ ,]+([\d.e+-]+)\s*"/i.exec(svg);
	if (!m) return null;
	const width = Number(m[1]);
	const height = Number(m[2]);
	return Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0 ? { width, height } : null;
}
