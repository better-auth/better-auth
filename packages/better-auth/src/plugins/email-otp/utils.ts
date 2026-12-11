export function toOTPIdentifier(
	type: "email-verification" | "sign-in" | "forget-password" | "change-email",
	email: string,
) {
	return `${type}-otp-${email}`;
}

export { splitAtLastColon } from "../../utils/otp-storage";
