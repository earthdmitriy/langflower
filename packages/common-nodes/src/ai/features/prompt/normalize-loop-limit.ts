/**
 * A loop limit param (`maxIterations`, `maxFeedbackTurns`): `0` = unlimited,
 * which is also what an unset or invalid value means.
 */
export const normalizeLoopLimit = (value: unknown): number => {
	const limit = Math.floor(Number(value));

	return Number.isFinite(limit) && limit > 0 ? limit : 0;
};
