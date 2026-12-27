import { Icon } from "./icons";

/** Title and Close of a popup; only the phone layout, where a popup is a sheet over the input, shows it. */
export function PopupHead({ title, onClose }: { title: string; onClose: () => void }) {
	return (
		<div class="popup-head">
			<span class="popup-head-title">{title}</span>
			<button type="button" class="popup-head-close" aria-label="Close" onClick={onClose}><Icon name="cross" /></button>
		</div>
	);
}
