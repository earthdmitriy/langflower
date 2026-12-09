import { computed, inject, Injectable, signal } from '@angular/core';
import { WorkflowExecutionService } from './workflow-execution.service';

/**
 * The canvas is locked during a run so that a stray click changes nothing.
 * **Unlock live edit** lifts that for the edits a run can take: new nodes and
 * wires, removed wires, removed nodes that were added during the run, input
 * values and settings (the running node takes them from its next step) and
 * labels.
 * UI-only and per tab: the server decides on its own what a run can take.
 */
@Injectable({ providedIn: 'root' })
export class LiveEditService {
	private readonly execution = inject(WorkflowExecutionService);
	private readonly unlockedSignal = signal(false);

	readonly unlocked = this.unlockedSignal.asReadonly();
	/** False when the run locks every edit on this canvas. */
	readonly canEdit = computed(
		() => !this.execution.isRunning() || this.unlocked(),
	);

	toggle(): void {
		this.unlockedSignal.update((unlocked) => !unlocked);
	}
}
