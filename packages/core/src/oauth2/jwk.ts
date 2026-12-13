/**
 * Every JWK member registered with the Private information class.
 *
 * @see https://www.iana.org/assignments/jose/jose.xhtml#web-key-parameters
 */
const PRIVATE_JWK_MEMBERS = [
	"d",
	"p",
	"q",
	"dp",
	"dq",
	"qi",
	"oth",
	"k",
	"priv",
];

/**
 * Whether a JWK carries private or symmetric key material.
 */
export function hasPrivateJwkMember(jwk: object): boolean {
	return PRIVATE_JWK_MEMBERS.some((member) => member in jwk);
}
