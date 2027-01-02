export interface CommunityPlugin {
	name: string;
	url: string;
	description: string;
	author: {
		name: string;
		github: string;
		avatar: string;
	};
}

export const communityPlugins: CommunityPlugin[] = [
	{
		name: "@dymo-api/better-auth",
		url: "https://github.com/TPEOficial/dymo-api-better-auth",
		description:
			"Sign Up Protection and validation of disposable emails (the world's largest database with nearly 14 million entries).",
		author: {
			name: "TPEOficial",
			github: "TPEOficial",
			avatar: "https://github.com/TPEOficial.png",
		},
	},
	{
		name: "better-auth-harmony",
		url: "https://github.com/gekorm/better-auth-harmony/",
		description:
			"Email & phone normalization and additional validation, blocking over 55,000 temporary email domains.",
		author: {
			name: "GeKorm",
			github: "GeKorm",
			avatar: "https://github.com/GeKorm.png",
		},
	},
	{
		name: "validation-better-auth",
		url: "https://github.com/Daanish2003/validation-better-auth",
		description:
			"Validate API request using any validation library (e.g., Zod, Yup)",
		author: {
			name: "Daanish2003",
			github: "Daanish2003",
			avatar: "https://github.com/Daanish2003.png",
		},
	},
	{
		name: "better-auth-localization",
		url: "https://github.com/marcellosso/better-auth-localization",
		description:
			"Localize and customize better-auth messages with easy translation and message override support.",
		author: {
			name: "marcellosso",
			github: "marcellosso",
			avatar: "https://github.com/marcellosso.png",
		},
	},
	{
		name: "@evensurface/better-auth-referral",
		url: "https://github.com/evensurface/better-auth-referral",
		description: "A Better Auth plugin for adding user referrals to your app.",
		author: {
			name: "Shivam Gupta",
			github: "shivamrun",
			avatar: "https://github.com/shivamrun.png",
		},
	},
	{
		name: "@evensurface/better-auth-context-dev",
		url: "https://github.com/evensurface/better-auth-context-dev",
		description:
			"Context.dev OAuth plugin for Better Auth with sign-in, account linking, and access to web search, scraping, and other Context.dev features using the user's authorized workspace credits.",
		author: {
			name: "Shivam Gupta",
			github: "shivamrun",
			avatar: "https://github.com/shivamrun.png",
		},
	},
	{
		name: "better-auth-attio-plugin",
		url: "https://github.com/tobimori/better-auth-attio-plugin",
		description: "Sync your products Better Auth users & workspaces with Attio",
		author: {
			name: "tobimori",
			github: "tobimori",
			avatar: "https://github.com/tobimori.png",
		},
	},
	{
		name: "better-auth-cloudflare",
		url: "https://github.com/zpg6/better-auth-cloudflare",
		description:
			"Seamlessly integrate with Cloudflare Workers, D1, Hyperdrive, KV, R2, and geolocation services. Includes CLI for project generation, automated resource provisioning on Cloudflare, and database migrations. Supports Next.js, Hono, and more!",
		author: {
			name: "zpg6",
			github: "zpg6",
			avatar: "https://github.com/zpg6.png",
		},
	},
	{
		name: "expo-better-auth-passkey",
		url: "https://github.com/kevcube/expo-better-auth-passkey",
		description:
			"Better-auth client plugin for using passkeys on mobile platforms in expo apps. Supports iOS, macOS, Android (and web!) by wrapping the existing better-auth passkey client plugin.",
		author: {
			name: "kevcube",
			github: "kevcube",
			avatar: "https://github.com/kevcube.png",
		},
	},
	{
		name: "better-auth-credentials-plugin",
		url: "https://github.com/erickweil/better-auth-credentials-plugin",
		description: "LDAP authentication plugin for Better Auth.",
		author: {
			name: "erickweil",
			github: "erickweil",
			avatar: "https://github.com/erickweil.png",
		},
	},
	{
		name: "better-auth-opaque",
		url: "https://github.com/TheUntraceable/better-auth-opaque",
		description:
			"Provides database-breach resistant authentication using the zero-knowledge OPAQUE protocol.",
		author: {
			name: "TheUntraceable",
			github: "TheUntraceable",
			avatar: "https://github.com/theuntraceable.png",
		},
	},
	{
		name: "better-auth-firebase-auth",
		url: "https://github.com/yultyyev/better-auth-firebase-auth",
		description:
			"Firebase Authentication plugin for Better Auth with built-in email service, Google Sign-In, and password reset functionality.",
		author: {
			name: "yultyyev",
			github: "yultyyev",
			avatar: "https://github.com/yultyyev.png",
		},
	},
	{
		name: "better-auth-university",
		url: "https://github.com/LuyxLLC/better-auth-university",
		description:
			"University plugin for allowing only specific email domains to be passed through. Includes a University model with name and domain.",
		author: {
			name: "Fyrlex",
			github: "Fyrlex",
			avatar: "https://github.com/Fyrlex.png",
		},
	},
	{
		name: "better-auth-paystack",
		url: "https://github.com/alexasomba/better-auth-paystack",
		description:
			"Production-ready Paystack billing plugin for Better Auth with native and locally managed subscriptions, one-time payments, organization billing, trials, secure webhooks, automated limits, and more.",
		author: {
			name: "alexasomba",
			github: "alexasomba",
			avatar: "https://github.com/alexasomba.png",
		},
	},
	{
		name: "better-auth-bachs",
		url: "https://github.com/grtsnx/better-auth-bachs",
		description:
			"Bachs billing plugin for Better Auth — hosted checkout, subscriptions, organization billing, payments, customer portal, and secure webhooks via the official @bachs/sdk.",
		author: {
			name: "Greatness Abolade",
			github: "grtsnx",
			avatar: "https://github.com/grtsnx.png",
		},
	},
	{
		name: "better-auth-flutterwave",
		url: "https://github.com/alexasomba/better-auth-flutterwave",
		description:
			"Flutterwave plugin for Better Auth — integrates Flutterwave payments, subscriptions, organization billing, marketplace split payments, webhooks, refunds, reconciliation, and more.",
		author: {
			name: "alexasomba",
			github: "alexasomba",
			avatar: "https://github.com/alexasomba.png",
		},
	},
	{
		name: "better-auth-solana-payments",
		url: "https://github.com/alexasomba/better-auth-solana-payments",
		description:
			"One-time Solana payment integration for Better Auth with Solana Pay checkout, server-side transfer verification, payment tracking, organization payments, and more.",
		author: {
			name: "alexasomba",
			github: "alexasomba",
			avatar: "https://github.com/alexasomba.png",
		},
	},
	{
		name: "better-auth-lark",
		url: "https://github.com/uselark/better-auth-lark",
		description:
			"Lark billing plugin that automatically creates customers and subscribes them to free plans on signup.",
		author: {
			name: "Vijit",
			github: "vijit-lark",
			avatar: "https://github.com/vijit-lark.png",
		},
	},
	{
		name: "stargate-better-auth",
		url: "https://github.com/neiii/stargate-better-auth",
		description:
			"Gate access to resources based on whether the user has starred a repository",
		author: {
			name: "neiii",
			github: "neiii",
			avatar: "https://github.com/neiii.png",
		},
	},
	{
		name: "@sequenzy/better-auth",
		url: "https://github.com/Sequenzy/sequenzy-better-auth",
		description:
			"Automatically add users to Sequenzy mailing lists on signup for seamless email marketing integration.",
		author: {
			name: "Sequenzy",
			github: "sequenzy",
			avatar: "https://sequenzy.com/logo.png",
		},
	},
	{
		name: "better-auth-nostr",
		url: "https://github.com/leon-wbr/better-auth-nostr",
		description: "Nostr authentication plugin for Better Auth (NIP-98).",
		author: {
			name: "leon-wbr",
			github: "leon-wbr",
			avatar: "https://github.com/leon-wbr.png",
		},
	},
	{
		name: "@ramiras123/better-auth-strapi",
		url: "https://github.com/Ramiras123/better-auth-strapi",
		description: "Plugin for authorization via strapi",
		author: {
			name: "Ramiras123",
			github: "ramiras123",
			avatar: "https://github.com/ramiras123.png",
		},
	},
	{
		name: "better-auth-razorpay",
		url: "https://github.com/iamjasonkendrick/better-auth-razorpay",
		description:
			"Razorpay payment plugin for Better Auth — integrates Razorpay payments, webhooks, and subscription flows.",
		author: {
			name: "iamjasonkendrick",
			github: "iamjasonkendrick",
			avatar: "https://github.com/iamjasonkendrick.png",
		},
	},
	{
		name: "better-auth-payu",
		url: "https://github.com/iamjasonkendrick/better-auth-payu",
		description:
			"PayU payment plugin for Better Auth — integrates PayU payments, webhooks, and subscription flows.",
		author: {
			name: "iamjasonkendrick",
			github: "iamjasonkendrick",
			avatar: "https://github.com/iamjasonkendrick.png",
		},
	},
	{
		name: "@agentaos/better-auth",
		url: "https://github.com/AgentaOS/agentaos/tree/main/packages/better-auth",
		description:
			"Better Auth plugin for AgentaOS merchant-of-record checkouts, subscriptions, and verified webhooks.",
		author: {
			name: "AgentaOS",
			github: "AgentaOS",
			avatar: "https://github.com/AgentaOS.png",
		},
	},
	{
		name: "better-invite",
		url: "https://github.com/better-invite/better-invite",
		description:
			"Easily create and manage user invitations, allowing you to invite users with customizable settings and track usage.",
		author: {
			name: "Sandy",
			github: "0-Sandy",
			avatar: "https://github.com/0-Sandy.png",
		},
	},
	{
		name: "better-auth-usos",
		url: "https://github.com/qamarq/better-auth-usos",
		description:
			"USOS plugin for Better Auth - allows students to authenticate using their university credentials via the USOS API. Using oauth 1a.",
		author: {
			name: "qamarq",
			github: "qamarq",
			avatar: "https://github.com/qamarq.png",
		},
	},
	{
		name: "better-auth-devtools",
		url: "https://github.com/C-W-D-Harshit/better-auth-devtools",
		description:
			"A devtools panel for Better Auth that lets you create managed test users from templates, switch between sessions instantly, inspect live session data, and edit fields like roles on the fly. All from a floating React UI that only runs in development.",
		author: {
			name: "C-W-D-Harshit",
			github: "C-W-D-Harshit",
			avatar: "https://github.com/C-W-D-Harshit.png",
		},
	},
	{
		name: "better-auth-audit-logs",
		url: "https://github.com/ejirocodes/better-auth-audit-logs",
		description:
			"Audit log plugin for Better Auth. Auto-captures auth events with severity inference, PII redaction, custom storage backends, and retention policies.",
		author: {
			name: "ejirocodes",
			github: "ejirocodes",
			avatar: "https://github.com/ejirocodes.png",
		},
	},
	{
		name: "better-near-auth",
		url: "https://github.com/elliotBraem/better-near-auth",
		description:
			"Sign in with NEAR plugin with built-in gasless relay for on-chain delegate actions.",
		author: {
			name: "efiz.near",
			github: "elliotBraem",
			avatar: "https://github.com/elliotBraem.png",
		},
	},
	{
		name: "ton-better-auth",
		url: "https://github.com/mhbdev/ton-better-auth",
		description: "Sign in with Ton Connect",
		author: {
			name: "mhbdev",
			github: "mhbdev",
			avatar: "https://github.com/mhbdev.png",
		},
	},
	{
		name: "@dbsc-toolkit/better-auth",
		url: "https://github.com/SulimanAbdulrazzaq/dbsc-toolkit",
		description:
			"Device Bound Session Credentials (DBSC) — binds sessions to a device-resident key so a stolen cookie can't be replayed from another machine. Native binding via TPM or Secure Enclave on Chromium 145+, with a Web Crypto polyfill for Firefox, Safari, and older Chromium.",
		author: {
			name: "SulimanAbdulrazzaq",
			github: "SulimanAbdulrazzaq",
			avatar: "https://github.com/SulimanAbdulrazzaq.png",
		},
	},
	{
		name: "better-auth-instagram",
		url: "https://github.com/rajatsandeepsen/better-auth-instagram",
		description: "Instagram Provider for Better Auth",
		author: {
			name: "Rajat Sandeep",
			github: "rajatsandeepsen",
			avatar: "https://github.com/rajatsandeepsen.png",
		},
	},
	{
		name: "better-auth-zoho",
		url: "https://github.com/rajatsandeepsen/better-auth-zoho",
		description: "Zoho Provider for Better Auth",
		author: {
			name: "Rajat Sandeep",
			github: "rajatsandeepsen",
			avatar: "https://github.com/rajatsandeepsen.png",
		},
	},
	{
		name: "better-auth-snapchat",
		url: "https://github.com/rajatsandeepsen/better-auth-snapchat",
		description: "Snapchat Provider for Better Auth",
		author: {
			name: "Rajat Sandeep",
			github: "rajatsandeepsen",
			avatar: "https://github.com/rajatsandeepsen.png",
		},
	},
	{
		name: "BYO (byo-oss)",
		url: "https://byo.dev",
		description: "Open-source packages for better-auth apps.",
		author: {
			name: "byo-oss",
			github: "byo-oss",
			avatar: "https://github.com/byo-oss.png",
		},
	},
	{
		name: "better-auth-email-challenge",
		url: "https://github.com/lapluviosilla/better-auth-email-challenge",
		description:
			"Passwordless, multi-device email challenge — one challenge completable by an approval link or OTP, with browser-bound session issuance for safe cross-device sign-in.",
		author: {
			name: "lapluviosilla",
			github: "lapluviosilla",
			avatar: "https://github.com/lapluviosilla.png",
		},
	},
	{
		name: "@better-geetest/better-auth-plugin-gt4",
		url: "https://github.com/typed-sigterm/better-geetest/tree/main/packages/better-auth-plugin-gt4",
		description:
			"Integrate GeeTest gt4 bot protection by adding captcha verification for key endpoints.",
		author: {
			name: "Typed SIGTERM",
			github: "typed-sigterm",
			avatar: "https://github.com/typed-sigterm.png",
		},
	},
	{
		name: "better-auth-evp",
		url: "https://github.com/qamarq/better-auth-evp",
		description:
			"Email Verification Protocol (Chrome origin trial) plugin - lets a supporting browser verify mailbox ownership in the background and sign the user in, with automatic fallback to any other sign-in method when unsupported.",
		author: {
			name: "qamarq",
			github: "qamarq",
			avatar: "https://github.com/qamarq.png",
		},
	},
	{
		name: "@eusend_dev/better-auth",
		url: "https://github.com/eusend-dev/eusend-better-auth",
		description:
			"Auth emails (verification, password reset, OTP, magic link, organization invitations) through eusend, an EU-hosted email API, with brandable templates, non-blocking sends, and optional contact sync for verified users.",
		author: {
			name: "eusend",
			github: "eusend-dev",
			avatar: "https://github.com/eusend-dev.png",
		},
	},
	{
		name: "@stellartools/betterauth-adapter",
		url: "https://github.com/payrouteshq/stellartools",
		description:
			"Integrate Stellar blockchain payments to your Better Auth setup.",
		author: {
			name: "Emmanuel Odii",
			github: "devodii",
			avatar: "https://github.com/devodii.png",
		},
	},
	{
		name: "@octopi-ai/better-enrollment",
		url: "https://github.com/OctopiAI/better-enrollment",
		description:
			"Invite-only sign-ups, role-merging invite links, and organization invites. Supports private (email-bound) and public (shareable, capped, revocable) invites, organization seat limits, and an append-only audit trail.",
		author: {
			name: "Talat Mahmud",
			github: "FalconiZzare",
			avatar: "https://github.com/FalconiZzare.png",
		},
	},
	{
		name: "good-webhooks",
		url: "https://github.com/pplytas/good-webhooks",
		description:
			"Authenticated webhook endpoint management with typed client APIs, scoped permissions, signing-secret rotation, and optional self-hosted delivery.",
		author: {
			name: "Panagiotis Plytas",
			github: "pplytas",
			avatar: "https://github.com/pplytas.png",
		},
	},
	{
		name: "better-auth-saml-idp",
		url: "https://github.com/mmcintosh/better-auth-saml-idp",
		description:
			"Turn Better Auth into a SAML 2.0 identity provider for Microsoft 365, Google Workspace, Okta, Salesforce, AWS and other service providers. SP registry with metadata import, signed and encrypted assertions, Single Logout, and step-up MFA.",
		author: {
			name: "Mark McIntosh",
			github: "mmcintosh",
			avatar: "https://github.com/mmcintosh.png",
		},
	},
	{
		name: "better-auth-multi-tenant",
		url: "https://github.com/Weesofficial/better-auth-multi-tenant",
		description:
			"Multi-tenancy by subdomain, custom domain or path: resolves the tenant from the request, binds each session to its tenant, rejects cross-tenant requests and unbound sessions, and scopes the organization, admin, SSO and API key plugins to the tenant.",
		author: {
			name: "Weesofficial",
			github: "Weesofficial",
			avatar: "https://github.com/Weesofficial.png",
		},
	},
	{
		name: "better-auth-captcha",
		url: "https://github.com/klynglabs/better-auth-captcha",
		description:
			"Client half of the captcha plugin. Solves Cloudflare Turnstile, reCAPTCHA v3, hCaptcha, or CaptchaFox challenges in the background and attaches the token to protected requests automatically. Requires better-auth 1.7+.",
		author: {
			name: "aarmful",
			github: "aarmful",
			avatar: "https://github.com/aarmful.png",
		},
	},
	{
		name: "tauri-plugin-better-auth",
		url: "https://github.com/laakal/tauri-plugin-better-auth",
		description:
			"Better Auth for Tauri desktop apps: browser sign-in with PKCE handed back by deep link or loopback, a session held in Rust (OS keychain), and a webview that never sees a token. Tauri 2 (0.1) and Tauri 3 alpha (0.2).",
		author: {
			name: "Enes Koç",
			github: "laakal",
			avatar: "https://github.com/laakal.png",
		},
	},
	{
		name: "better-auth-loginllama",
		url: "https://github.com/joshghent/better-auth-loginllama",
		description:
			"Scores each email/password sign-in for account takeover risk (Tor, VPN, impossible travel, bots) with LoginLlama and blocks risky ones before the session is created. Fails open if the API is slow or down.",
		author: {
			name: "Josh Ghent",
			github: "joshghent",
			avatar: "https://github.com/joshghent.png",
		},
	},
	{
		name: "better-auth-waitlist",
		url: "https://github.com/slargat/better-auth-waitlist",
		description:
			"A complete waitlist: a live queue with positions, status links, referrals, single-use invites, manager tools, and invite-only sign-up across every sign-up method.",
		author: {
			name: "Seifeddine Largat",
			github: "slargat",
			avatar: "https://github.com/slargat.png",
		},
	},
	{
		name: "better-auth-trustware",
		url: "https://github.com/danielmerja/better-auth-trustware",
		description:
			"Crypto billing for Better Auth, settled through Trustware: subscriptions with renewal invoices and grace periods, one-time purchases, prorated plan changes, trials, organization billing, and feature and limit access control.",
		author: {
			name: "Daniel Merja",
			github: "danielmerja",
			avatar: "https://github.com/danielmerja.png",
		},
	},
	{
		name: "@mockatoo/connect-better-auth",
		url: "https://github.com/mockatoo/connectors/tree/main/packages/connect-better-auth",
		description:
			"Hosted mock OAuth provider for development, E2E tests, CI and coding agents. Drop-in mocks of the Google, GitHub, Microsoft, Apple, Discord, LinkedIn, X and Facebook providers, so app code and the real token exchange stay unchanged, with no app registration or real accounts.",
		author: {
			name: "Tianhui Michael Li",
			github: "tianhuil",
			avatar: "https://github.com/tianhuil.png",
		},
	},
	{
		name: "@mailkite/better-auth-inbox",
		url: "https://github.com/mailkite/mailkite-better-auth-inbox",
		description:
			"Give your app a real mailbox. Receive inbound email as signature-verified webhooks, then list, read, thread and reply through session-scoped endpoints — scoped per user or per organization.",
		author: {
			name: "MailKite",
			github: "mailkite",
			avatar: "https://github.com/mailkite.png",
		},
	},
	{
		name: "@seereal/better-auth",
		url: "https://github.com/SeeReal-email/integrations/tree/main/better-auth",
		description:
			"Blocks disposable, undeliverable and mistyped emails at sign-up, magic link, email OTP and change email using the SeeReal API. Fails open if the API is slow or down.",
		author: {
			name: "SeeReal",
			github: "SeeReal-email",
			avatar: "https://github.com/SeeReal-email.png",
		},
	},
	{
		name: "vpndetection-better-auth",
		url: "https://github.com/vpndetection-io/sdk-nodejs-better-auth",
		description:
			"Checks the address behind each sign-up with the VPNDetection API and refuses the kinds of address you choose (VPN, Tor, relay, proxy or hosting) with a 403 before the user is created. Fails open if the API is slow or down.",
		author: {
			name: "VPNDetection",
			github: "vpndetection-io",
			avatar: "https://github.com/vpndetection-io.png",
		},
	},
	{
		name: "@agentregistrar/better-auth-wag",
		url: "https://github.com/agentregistrar/better-auth-wag",
		description:
			"OAuth Provider companion plugin for Workload Authorization Grant (WAG / RFC 7523 jwt-bearer) and MCP Enterprise-Managed Authorization (ID-JAG).",
		author: {
			name: "Agent Registrar",
			github: "agentregistrar",
			avatar: "https://github.com/agentregistrar.png",
		},
	},
	{
		name: "better-auth-claude-billing",
		url: "https://github.com/uziiuzair/better-auth-claude-billing",
		description:
			"Claude Platform linked billing: users link their own Claude organization, and the Claude API calls you make for them are billed to it, not you. No API key changes hands.",
		author: {
			name: "Uzair Hayat",
			github: "uziiuzair",
			avatar: "https://github.com/uziiuzair.png",
		},
	},
	{
		name: "better-auth-nitro-ui",
		url: "https://github.com/rohanskalkat/better-auth-nitro-ui",
		description:
			"Server and client plugins that run Better Auth in NitroUI apps on iOS, Android, and macOS — secure cookie storage, browser OAuth sessions, deep links, and session refetch.",
		author: {
			name: "rohanskalkat",
			github: "rohanskalkat",
			avatar: "https://github.com/rohanskalkat.png",
		},
	},
	{
		name: "better-auth-rebac",
		url: "https://github.com/JonasLaux/better-auth-rebac",
		description:
			"Type-safe relationship-based authorization for individual resources, with direct and team roles stored in one PostgreSQL table.",
		author: {
			name: "Jonas Laux",
			github: "JonasLaux",
			avatar: "https://github.com/JonasLaux.png",
		},
	},
	{
		name: "internetdata-better-auth",
		url: "https://github.com/internetdata/sdk-nodejs-better-auth",
		description:
			"Looks up the address behind each sign-up with the InternetData API and refuses the ones your rule matches (a country, a network, or a VPN, proxy, Tor or hosting address) with a 403 before the user is created. Fails open if the API is slow or down.",
		author: {
			name: "InternetData",
			github: "internetdata",
			avatar: "https://github.com/internetdata.png",
		},
	},
	{
		name: "@rolebook/better-auth",
		url: "https://github.com/rolebook-authz/rolebook/tree/main/packages/better-auth",
		description:
			"Authorization for Better Auth applications. Role-based and attribute-based permissions, resource sharing and invitations, with data stored in your own database.",
		author: {
			name: "Rolebook",
			github: "rolebook-authz",
			avatar: "https://github.com/rolebook-authz.png",
		},
	},
	{
		name: "better-nudge",
		url: "https://github.com/Benoitded/better-nudge",
		description:
			"Reminder email sequences written in code, with a dry run by default, one-click unsubscribe, email preferences, and an admin to preview and switch them live.",
		author: {
			name: "Benoitded",
			github: "Benoitded",
			avatar: "https://github.com/Benoitded.png",
		},
	},
	{
		name: "@studid/better-auth-studid",
		url: "https://github.com/andrwagn/better-auth-studid",
		description:
			"Sign in with your university. Users log in with their own university account (SAML, eduGAIN, thousands of institutions); the user record gets the institution, the roles (student, staff, faculty) and a stable anonymous ID.",
		author: {
			name: "Studid",
			github: "andrwagn",
			avatar: "https://github.com/andrwagn.png",
		},
	},
	{
		name: "@refgrow/better-auth",
		url: "https://github.com/refgrow/better-auth",
		description:
			"Affiliate and referral tracking with Refgrow. Links each new user to the partner who sent them, on every sign-up method, and gives you the partner's code for your checkout.",
		author: {
			name: "Refgrow",
			github: "refgrow",
			avatar: "https://github.com/refgrow.png",
		},
	},
	{
		name: "better-auth-galantis-engine",
		url: "https://github.com/GalantisHQ/galantis-engine-better-auth",
		description:
			"Sends verification, password reset, magic link, one-time code, two-factor and organization invitation emails through Galantis Engine, and phone number codes on WhatsApp. Test the messages on your own machine, without an account.",
		author: {
			name: "Galantis Engine",
			github: "GalantisHQ",
			avatar: "https://github.com/GalantisHQ.png",
		},
	},
];
