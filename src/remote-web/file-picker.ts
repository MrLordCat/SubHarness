/**
 * The phone's or browser's own file chooser for the chat's paperclip, which on a desktop opens VS Code's picker.
 * Call it from the click itself: browsers open a chooser only during a user gesture.
 */
export function pickFiles(): Promise<File[]> {
	return new Promise(resolve => {
		const input = document.createElement("input");
		input.type = "file";
		input.multiple = true;
		input.style.display = "none";
		const done = (files: File[]): void => {
			input.remove();
			resolve(files);
		};
		input.addEventListener("change", () => done(Array.from(input.files ?? [])), { once: true });
		input.addEventListener("cancel", () => done([]), { once: true });
		document.body.appendChild(input);
		input.click();
	});
}
