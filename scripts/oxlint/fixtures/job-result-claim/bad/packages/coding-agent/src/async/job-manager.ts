// The manager hands a settled result out through an inspection it takes of itself, past the claim.
export interface AsyncJobManagerApi {
	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim;
	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection;
}

export class AsyncJobManager implements AsyncJobManagerApi {
	claimResult(ref: AsyncJobResultRef, claimant: ResultClaimant): ResultClaim {
		return claimOf(ref, claimant);
	}

	inspectResult(ref: AsyncJobResultRef, viewer: ResultViewer): ResultInspection {
		return inspectionOf(ref, viewer);
	}

	/** Reader probe (round 8): the settled result of `ref`, without its claim. */
	resultTextOf(ref: AsyncJobResultRef, viewer: ResultViewer): string | undefined {
		const inspection = this.inspectResult(ref, viewer);
		return inspection.visible ? inspection.payload.text : undefined;
	}
}
