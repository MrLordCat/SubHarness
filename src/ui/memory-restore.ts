import * as vscode from "vscode";
import type { SharedMemoryService } from "../memory/shared-memory-service";
import type { SharedMemoryRestoreCandidate } from "../memory/types";
import { humanScopeLabel } from "./memory-manager";

interface RestoreItem extends vscode.QuickPickItem {
	candidate: SharedMemoryRestoreCandidate;
}

function restoreItem(candidate: SharedMemoryRestoreCandidate): RestoreItem {
	const { entry, replaces, backedUpAt } = candidate;
	return {
		label: entry.title,
		description: `${replaces ? "changed since" : "deleted"} · ${humanScopeLabel(entry.scope, entry.scopeId)}`,
		detail: `Backup of ${new Date(backedUpAt).toLocaleString()} · ${entry.content.replace(/\s+/g, " ").slice(0, 160)}`,
		candidate,
	};
}

/** Lets the user bring entries back that were deleted or changed since a backup. */
export async function restoreMemoryFromBackup(memory: SharedMemoryService): Promise<void> {
	const candidates = await memory.restorable();
	if (candidates.length === 0) {
		vscode.window.showInformationMessage("The backups of shared memory hold nothing that is missing or changed now.");
		return;
	}
	const picked = await vscode.window.showQuickPick(candidates.map(restoreItem), {
		title: "Restore Shared Memory",
		placeHolder: "Entries of the backups that are deleted or changed now",
		canPickMany: true,
		matchOnDescription: true,
		matchOnDetail: true,
	});
	if (!picked || picked.length === 0) {
		return;
	}
	// Newest backup first: of two picked versions of one entry the newer one wins.
	const entries = new Map(picked.map(item => item.candidate.entry).reverse().map(entry => [entry.id, entry]));
	try {
		await memory.restore([...entries.values()]);
		vscode.window.showInformationMessage(`Restored ${entries.size} shared memory ${entries.size === 1 ? "entry" : "entries"}.`);
	} catch (error) {
		vscode.window.showErrorMessage(`Shared memory was not restored: ${error instanceof Error ? error.message : String(error)}`);
	}
}
