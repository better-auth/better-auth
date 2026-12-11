import type { DBTransactionAdapter, Where } from "./index";

export const captureStoredDateText = Symbol.for(
	"better-auth.captureStoredDateText",
);

/** Reads the stored text alongside a date for conditional writes that must match its original encoding. */
export async function findOneWithStoredDate<T>(
	adapter: Pick<DBTransactionAdapter, "findOne">,
	query: { model: string; where: Where[] },
	field: string,
) {
	let storedDateText: string | undefined;
	const request = {
		...query,
		select: ["id", field],
		[captureStoredDateText](key: string, value: string) {
			if (key === field) storedDateText = value;
		},
	};
	const row = await adapter.findOne<T>(request);
	return { row, storedDateText };
}
