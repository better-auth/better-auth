type ParseBoundedRoleListOptions = {
	knownRoles?: Readonly<Record<string, unknown>> | undefined;
	extraKnownRole?: string | undefined;
};

/**
 * Splits a role value into distinct trimmed, non-empty role names in first-seen
 * order, stopping early when `maxDistinct` is exceeded. When `knownRoles` or
 * `extraKnownRole` is provided, only roles absent from that set count toward
 * `maxDistinct`.
 */
export function parseBoundedRoleList(
	roles: string | readonly string[],
	maxDistinct: number,
	options?: ParseBoundedRoleListOptions | undefined,
): { roles: string[]; overflow: boolean } {
	const entries = Array.isArray(roles) ? roles : [roles];
	const seen = new Set<string>();
	const result: string[] = [];
	let unknownCount = 0;

	for (const entry of entries) {
		if (typeof entry !== "string" || entry.length === 0) {
			continue;
		}
		let start = 0;
		while (start <= entry.length) {
			const commaIndex = entry.indexOf(",", start);
			const end = commaIndex === -1 ? entry.length : commaIndex;
			const role = entry.slice(start, end).trim();
			if (role.length > 0 && !seen.has(role)) {
				const known =
					role === options?.extraKnownRole ||
					(options?.knownRoles && Object.hasOwn(options.knownRoles, role));
				if (!known && ++unknownCount > maxDistinct) {
					return { roles: result, overflow: true };
				}
				seen.add(role);
				result.push(role);
			}
			if (commaIndex === -1) {
				break;
			}
			start = commaIndex + 1;
		}
	}

	return { roles: result, overflow: false };
}

/**
 * Splits a role value into a deduplicated list of trimmed, non-empty role names.
 *
 * Roles are stored as a comma separated string (`"admin,owner"`), and may be
 * submitted either as that string or as an array. Any whitespace around a
 * role name is removed so that `"admin, owner"`, `["admin", " owner"]` and
 * `"admin,owner"` all resolve to the same roles.
 *
 * Every role comparison and every write of a role column must go through this
 * helper (or `parseRoles`), so a padded role name can never be stored in a
 * form that one check matches and another does not.
 */
export function parseRoleList(roles: string | string[]): string[] {
	return parseBoundedRoleList(roles, Number.POSITIVE_INFINITY).roles;
}

/**
 * Normalizes a role value into the deduplicated comma separated string that is
 * stored in the database. Whitespace around each role name is removed and empty
 * entries are dropped.
 */
export function parseRoles(roles: string | string[]): string {
	return parseRoleList(roles).join(",");
}
