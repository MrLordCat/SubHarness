/**
 * What a plugin's layout may contain. The chat page builds the layout from these lists (plugin-template.ts); the host
 * reads the same lists to tell the author at install time what the page would leave out. No DOM and no Node here.
 */

export const LAYOUT_HTML_TAGS: ReadonlySet<string> = new Set([
	"div", "span", "p", "b", "i", "strong", "em", "small", "sub", "sup", "br", "hr", "ul", "ol", "li", "dl", "dt", "dd", "code", "pre", "kbd",
	"h1", "h2", "h3", "h4", "h5", "h6", "section", "header", "footer", "table", "thead", "tbody", "tr", "th", "td", "button", "details", "summary",
	"progress", "meter",
]);
/** No image, use, foreignObject or link: they load or carry what the list cannot check. */
export const LAYOUT_SVG_TAGS: ReadonlySet<string> = new Set([
	"svg", "g", "path", "line", "polyline", "polygon", "rect", "circle", "ellipse", "text", "tspan", "defs", "linearGradient", "radialGradient", "stop",
	"clipPath", "mask", "title",
]);
/** Elements the chat draws itself, with the attributes that name their values. */
export const LAYOUT_DRAWN_TAGS: Readonly<Record<string, readonly string[]>> = { "sh-spark": ["values", "max"], "sh-bar": ["value", "max"] };
export const LAYOUT_COMMON_ATTRIBUTES = /^(?:class|id|title|role|dir|lang|aria-[a-z]+)$/;
export const LAYOUT_HTML_ATTRIBUTES: ReadonlySet<string> = new Set(["colspan", "rowspan", "open", "value", "max", "min", "low", "high", "optimum"]);
export const LAYOUT_SVG_ATTRIBUTES: ReadonlySet<string> = new Set([
	"viewBox", "preserveAspectRatio", "width", "height", "x", "y", "x1", "y1", "x2", "y2", "cx", "cy", "r", "rx", "ry", "fx", "fy", "d", "points", "dx", "dy",
	"transform", "pathLength", "offset", "gradientUnits", "gradientTransform", "clipPathUnits", "maskUnits", "text-anchor", "dominant-baseline",
	"fill", "fill-opacity", "fill-rule", "stroke", "stroke-width", "stroke-opacity", "stroke-linecap", "stroke-linejoin", "stroke-dasharray",
	"stroke-dashoffset", "opacity", "stop-color", "stop-opacity", "font-size", "font-weight", "clip-path", "mask", "vector-effect",
]);
const LAYOUT_BINDINGS: ReadonlySet<string> = new Set(["style", "data-if", "data-each", "data-action"]);

export const LAYOUT_LIMITS = { htmlChars: 100_000, cssChars: 100_000, elements: 1_500, each: 200, sparkPoints: 240, problems: 20 } as const;

/** An address in a style or attribute; a reference inside the layout such as url(#gradient) is fine. */
const FOREIGN_URL = /(?:url|image|image-set|src)\(\s*(?!["']?#)/i;
const CSS_ESCAPE = /\\(?:([0-9a-f]{1,6})\s?|([^\n]))/gi;
/** At-rules that stay inside the layout; @property and @font-face, for one, may reach the whole page. */
const OUTER_RULE = /@(?!(?:-webkit-)?keyframes\b|media\b|supports\b|container\b|layer\b|starting-style\b)[a-z-]+/i;

/** Custom properties keep their text as written, so `u\72l(` has to be read the way the browser will read it. */
export function loadsAddress(css: string): boolean {
	const plain = css.replace(CSS_ESCAPE, (_match, hex?: string, character?: string) => {
		const code = hex ? Number.parseInt(hex, 16) : 0;
		return hex ? (code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : "\ufffd") : character ?? "";
	});
	return FOREIGN_URL.test(css) || FOREIGN_URL.test(plain);
}

/** The at-rule in this CSS that could reach past the layout. */
export function outerRule(css: string): string | undefined {
	return OUTER_RULE.exec(css)?.[0];
}

const VOID_TAGS: ReadonlySet<string> = new Set(["br", "hr"]);
const lower = (values: Iterable<string>): Set<string> => new Set([...values].map(value => value.toLowerCase()));
const HTML_NAMES = lower(LAYOUT_HTML_TAGS);
const SVG_NAMES = lower(LAYOUT_SVG_TAGS);
const PLAIN_ATTRIBUTES = lower([...LAYOUT_HTML_ATTRIBUTES, ...LAYOUT_SVG_ATTRIBUTES, ...LAYOUT_BINDINGS]);
const ATTRIBUTE = /\s*([^\s=>/"']+)(?:\s*=\s*("[^"]*"|'[^']*'|[^\s>]+))?/y;

/** What the chat would leave out or misread, in words for the plugin's author; empty when the layout is fine. */
export function lintLayout(html: string, css = ""): string[] {
	const problems = new Set<string>();
	if (html.length > LAYOUT_LIMITS.htmlChars) {
		return [`The layout is longer than ${LAYOUT_LIMITS.htmlChars.toLocaleString("en-US")} characters.`];
	}
	if (css.length > LAYOUT_LIMITS.cssChars) {
		problems.add(`The styles are longer than ${LAYOUT_LIMITS.cssChars.toLocaleString("en-US")} characters; the rest is left out.`);
	}
	const text = html.replace(/<!--[\s\S]*?-->/g, "");
	for (const match of text.matchAll(/<([a-zA-Z][\w:-]*)/g)) {
		const tag = match[1].toLowerCase();
		const drawn = Object.hasOwn(LAYOUT_DRAWN_TAGS, tag) ? LAYOUT_DRAWN_TAGS[tag] : undefined;
		if (!drawn && !HTML_NAMES.has(tag) && !SVG_NAMES.has(tag)) {
			problems.add(`<${match[1]}> is not available in a plugin layout.${tag === "style" ? " Put the styles in the css file." : tag === "script" ? " Compute values in main.mjs and send them as data." : ""}`);
			continue;
		}
		ATTRIBUTE.lastIndex = match.index + match[0].length;
		let end = ATTRIBUTE.lastIndex;
		for (let attribute = ATTRIBUTE.exec(text); attribute; attribute = ATTRIBUTE.exec(text)) {
			end = ATTRIBUTE.lastIndex;
			const name = attribute[1].toLowerCase();
			if (!LAYOUT_COMMON_ATTRIBUTES.test(name) && !PLAIN_ATTRIBUTES.has(name) && !drawn?.includes(name)) {
				problems.add(`The attribute ${attribute[1]} is not available on <${match[1]}>.`);
			} else if (name === "data-action" && tag !== "button") {
				problems.add(`data-action works on <button> only, not on <${match[1]}>.`);
			} else if (attribute[2] && loadsAddress(attribute[2])) {
				problems.add(`The attribute ${attribute[1]} on <${match[1]}> may not load an address.`);
			}
		}
		if (/^\s*\/>/.test(text.slice(end, end + 20)) && !drawn && !VOID_TAGS.has(tag) && !SVG_NAMES.has(tag)) {
			problems.add(`<${match[1]}/> does not close itself in HTML: write <${match[1]}></${match[1]}>.`);
		}
	}
	const styles = css.replace(/\/\*[\s\S]*?\*\//g, "");
	if (loadsAddress(styles)) {
		problems.add("The styles may not load an address with url(); draw it with CSS or inline SVG instead.");
	}
	const outer = outerRule(styles);
	if (outer) {
		problems.add(`${outer} is not available in a plugin's styles.`);
	}
	return [...problems].slice(0, LAYOUT_LIMITS.problems);
}
