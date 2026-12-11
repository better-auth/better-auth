/**
 * Must stay aligned with `PLACEHOLDER_EMAIL_DOMAIN` in
 * `packages/core/src/utils/email.ts`.
 *
 * @see https://www.rfc-editor.org/rfc/rfc2606.html#section-2
 * @see https://www.rfc-editor.org/rfc/rfc6761.html#section-6.4
 */
const PLACEHOLDER_EMAIL_DOMAIN = "placeholder.invalid";

/**
 * Reports whether an email address belongs to the reserved
 * `placeholder.invalid` domain (or any subdomain of it) used by
 * `createPlaceholderEmail`.
 */
export function isPlaceholderEmail(email: string): boolean {
	const atIndex = email.lastIndexOf("@");
	if (atIndex === -1) {
		return false;
	}
	const domain = email
		.slice(atIndex + 1)
		.trim()
		.replace(/\.+$/, "")
		.toLowerCase();
	return (
		domain === PLACEHOLDER_EMAIL_DOMAIN ||
		domain.endsWith(`.${PLACEHOLDER_EMAIL_DOMAIN}`)
	);
}
