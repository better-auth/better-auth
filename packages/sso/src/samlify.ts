import samlifyDefault, * as samlifyNamespace from "samlify";

/**
 * CJS `samlify` default is sometimes undefined under ESM due to interop issues (#8697)
 * So we prefer the namespace when it looks complete, else the default binding, else the namespace as fallback.
 */
export const saml: typeof samlifyDefault = /* #__PURE__ */ (() => {
	const namespaceLooksComplete =
		typeof samlifyNamespace.SPMetadata === "function" &&
		typeof samlifyNamespace.setSchemaValidator === "function";

	return namespaceLooksComplete
		? (samlifyNamespace as unknown as typeof samlifyDefault)
		: (samlifyDefault ??
				(samlifyNamespace as unknown as typeof samlifyDefault));
})();

let schemaValidatorRegistered = false;

const fastValidator = {
	async validate(xml: string) {
		const { XMLValidator } = await import("fast-xml-parser");
		const isValid = XMLValidator.validate(xml, {
			allowBooleanAttributes: true,
		});
		if (isValid === true) return "SUCCESS_VALIDATE_XML";
		throw "ERR_INVALID_XML";
	},
};

/**
 * Registers the fast-xml-parser schema validator on `samlify` lazily on first
 * SAML use so importing `@better-auth/sso` has no top-level XML/SAML side effects.
 */
export function ensureSamlSchemaValidator(): void {
	if (schemaValidatorRegistered) return;
	saml.setSchemaValidator(fastValidator);
	schemaValidatorRegistered = true;
}
