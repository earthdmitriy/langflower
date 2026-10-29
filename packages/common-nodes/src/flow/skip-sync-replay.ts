import { Observable } from 'rxjs';

/**
 * `value$` replays the last value on every subscribe. That value belongs to a
 * previous walk or call. Drop emissions that happen inside `subscribe` and
 * keep later ones.
 */
export const skipSyncReplay = <T>(source: Observable<T>): Observable<T> =>
	new Observable((subscriber) => {
		let open = false;
		const subscription = source.subscribe({
			next: (value) => {
				if (open) {
					subscriber.next(value);
				}
			},
			error: (error: unknown) => {
				subscriber.error(error);
			},
			complete: () => {
				subscriber.complete();
			},
		});
		open = true;

		return () => {
			subscription.unsubscribe();
		};
	});
