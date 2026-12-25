import { Fragment, type ComponentChildren } from "preact";
import type { Token, Tokens } from "marked";
import { postMessage } from "./api";
import { ChatImage, isPictureTarget, showImage } from "./chat-image";
import { copyLabel, useCopyFeedback } from "./clipboard";
import { Icon } from "./icons";
import { codeFileTarget, linkFileTarget, parseFileReference } from "../shared/file-reference";
import { safeHref, tableToHtml, tableToTsv } from "../shared/markdown-copy";
import { lexMarkdown } from "./markdown-lex";

export function Markdown({ text }: { text: string }) {
	return <div class="md">{renderBlocks(lexMarkdown(text))}</div>;
}

function renderBlocks(tokens: Token[]): ComponentChildren[] {
	return tokens.map((token, index) => renderBlockToken(token, index));
}

function renderBlockToken(token: Token, key: number): ComponentChildren {
	switch (token.type) {
		case "space":
		case "def":
			return null;
		case "heading": {
			const heading = token as Tokens.Heading;
			const depth = Math.min(6, Math.max(1, heading.depth));
			const Tag = `h${depth}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
			return <Tag key={key}>{renderInline(heading.tokens)}</Tag>;
		}
		case "paragraph":
			return <p key={key}>{renderInline((token as Tokens.Paragraph).tokens)}</p>;
		case "text": {
			const text = token as Tokens.Text;
			return text.tokens ? renderInline(text.tokens) : <p key={key}>{text.text}</p>;
		}
		case "code": {
			const code = token as Tokens.Code;
			return <CodeBlock key={key} code={code.text} lang={code.lang} />;
		}
		case "blockquote":
			return <blockquote key={key}>{renderBlocks((token as Tokens.Blockquote).tokens)}</blockquote>;
		case "list": {
			const list = token as Tokens.List;
			const Tag = list.ordered ? "ol" : "ul";
			const start = list.ordered && typeof list.start === "number" ? list.start : undefined;
			return (
				<Tag key={key} start={start}>
					{list.items.map((item, index) => <li key={index}>{renderListItem(item)}</li>)}
				</Tag>
			);
		}
		case "table":
			return <MarkdownTable key={key} table={token as Tokens.Table} />;
		case "hr":
			return <hr key={key} />;
		case "html":
			return <div key={key} class="md-raw">{(token as Tokens.HTML).raw}</div>;
		case "checkbox":
			return <TaskBox key={key} checked={(token as Tokens.Checkbox).checked} />;
		default: {
			const generic = token as Tokens.Generic;
			if (Array.isArray(generic.tokens)) {
				return <Fragment key={key}>{renderBlocks(generic.tokens)}</Fragment>;
			}
			return typeof generic.text === "string" ? <p key={key}>{generic.text}</p> : null;
		}
	}
}

function TaskBox({ checked }: { checked: boolean }) {
	return <input type="checkbox" class="md-task" checked={checked} disabled aria-label={checked ? "Done" : "Not done"} />;
}

/** A wide table scrolls on its own; its buttons copy it for a spreadsheet or document, or as Markdown. */
function MarkdownTable({ table }: { table: Tokens.Table }) {
	const feedback = useCopyFeedback();
	return (
		<div class="md-table-block">
			<div class="md-table-tools" data-copy-skip>
				<button
					type="button"
					class="md-copy"
					title="Copy the table: spreadsheets get cells, documents and mail get a table"
					onClick={() => feedback.copy({ plain: tableToTsv(table), html: tableToHtml(table) }, "table")}
				>
					{copyLabel(feedback, "table", "Copy")}
				</button>
				<button
					type="button"
					class="md-copy"
					title="Copy the table as Markdown"
					onClick={() => feedback.copy({ plain: table.raw.trim() }, "markdown")}
				>
					{copyLabel(feedback, "markdown", "Markdown")}
				</button>
			</div>
			<div class="md-table-scroll">
				<table class="md-table">
					<thead>
						<tr>
							{table.header.map((cell, index) => (
								<th key={index} style={{ textAlign: cell.align ?? undefined }}>{renderInline(cell.tokens)}</th>
							))}
						</tr>
					</thead>
					{table.rows.length > 0 ? (
						<tbody>
							{table.rows.map((row, rowIndex) => (
								<tr key={rowIndex}>
									{row.map((cell, cellIndex) => (
										<td key={cellIndex} style={{ textAlign: cell.align ?? undefined }}>{renderInline(cell.tokens)}</td>
									))}
								</tr>
							))}
						</tbody>
					) : null}
				</table>
			</div>
		</div>
	);
}

/** The lexer puts a task item's checkbox among the item's tokens. */
function renderListItem(item: Tokens.ListItem): ComponentChildren {
	return item.tokens ? renderBlocks(item.tokens) : item.text;
}

function renderInline(tokens: Token[] | undefined): ComponentChildren[] {
	return tokens ? tokens.map((token, index) => renderInlineToken(token, index)) : [];
}

function fileName(target: string): string {
	return (parseFileReference(target)?.path ?? target).split(/[\\/]/).pop() ?? target;
}

const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp|bmp|svg\+xml);base64,[A-Za-z0-9+/=]+$/i;

/** A local image shows in place. One on the web stays a link: loading it would tell its server that the chat was read. */
function MarkdownImage({ image }: { image: Tokens.Image }) {
	if (DATA_IMAGE.test(image.href)) {
		return <span class="chat-image"><img src={image.href} alt={image.text} /></span>;
	}
	const href = safeHref(image.href);
	if (href) {
		return <a href={href} title={image.title ?? href} target="_blank" rel="noreferrer noopener"><Icon name="image" size={12} /> {image.text || href}</a>;
	}
	const target = linkFileTarget(image.href);
	return target
		? <ChatImage source={{ kind: "file", target }} label={image.text || fileName(target)} />
		: <span class="md-image">{image.text}</span>;
}

function fileHandlers(target: string) {
	const open = (event: Event) => {
		event.preventDefault();
		event.stopPropagation();
		if (isPictureTarget(target)) {
			showImage({ kind: "file", target }, fileName(target));
			return;
		}
		postMessage({ type: "openFileReference", target });
	};
	return {
		onClick: open,
		onKeyDown: (event: KeyboardEvent) => {
			if (event.key === "Enter" || event.key === " ") { open(event); }
		},
	};
}

function renderInlineToken(token: Token, key: number): ComponentChildren {
	switch (token.type) {
		case "text": {
			const text = token as Tokens.Text;
			return text.tokens ? <Fragment key={key}>{renderInline(text.tokens)}</Fragment> : text.text;
		}
		case "escape":
			return (token as Tokens.Escape).text;
		case "strong":
			return <strong key={key}>{renderInline((token as Tokens.Strong).tokens)}</strong>;
		case "em":
			return <em key={key}>{renderInline((token as Tokens.Em).tokens)}</em>;
		case "del":
			return <del key={key}>{renderInline((token as Tokens.Del).tokens)}</del>;
		case "codespan": {
			const text = (token as Tokens.Codespan).text;
			const decoded = text.replace(/&(?:amp|lt|gt|quot|#39);/g, entity => ({ "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" })[entity] ?? entity);
			const target = codeFileTarget(decoded);
			return target
				? <code key={key} class="md-inline-code md-file-ref" role="link" tabIndex={0} title={`Open ${target}`} {...fileHandlers(target)}>{text}</code>
				: <code key={key} class="md-inline-code">{text}</code>;
		}
		case "br":
			return <br key={key} />;
		case "link": {
			const link = token as Tokens.Link;
			const href = safeHref(link.href);
			if (!href) {
				const target = linkFileTarget(link.href);
				return target
					? <a key={key} class="md-file-link" role="link" tabIndex={0} title={target} {...fileHandlers(target)}>{renderInline(link.tokens)}</a>
					: <Fragment key={key}>{renderInline(link.tokens)}</Fragment>;
			}
			return (
				<a key={key} href={href} title={link.title ?? undefined} target="_blank" rel="noreferrer noopener">
					{renderInline(link.tokens)}
				</a>
			);
		}
		case "image":
			return <MarkdownImage key={key} image={token as Tokens.Image} />;
		case "html":
			return <span key={key} class="md-raw">{(token as Tokens.HTML).raw}</span>;
		case "checkbox":
			return <TaskBox key={key} checked={(token as Tokens.Checkbox).checked} />;
		default: {
			const generic = token as Tokens.Generic;
			if (Array.isArray(generic.tokens)) {
				return <Fragment key={key}>{renderInline(generic.tokens)}</Fragment>;
			}
			return typeof generic.text === "string" ? generic.text : generic.raw;
		}
	}
}

function CodeBlock({ code, lang }: { code: string; lang: string | undefined }) {
	const feedback = useCopyFeedback();
	return (
		<div class="md-code">
			<div class="md-code-head" data-copy-skip>
				<span class="md-code-lang">{lang || "code"}</span>
				<button
					type="button"
					class="md-copy"
					title={feedback.state === "failed" ? "Clipboard is not available" : undefined}
					onClick={() => feedback.copy({ plain: code }, "code")}
				>
					{copyLabel(feedback, "code", "Copy")}
				</button>
			</div>
			<pre data-lang={lang || undefined}><code>{code}</code></pre>
		</div>
	);
}
