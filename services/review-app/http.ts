// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** Response helpers for the review control plane: one header policy for every route the app answers. */

const JSON_CSP = "default-src 'none'; frame-ancestors 'none'";

function securityHeaders(contentType: string, csp: string): Headers {
	return new Headers({
		"content-type": contentType,
		"x-content-type-options": "nosniff",
		"referrer-policy": "no-referrer",
		"x-frame-options": "DENY",
		"content-security-policy": csp,
		"permissions-policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
		"strict-transport-security": "max-age=31536000; includeSubDomains",
	});
}

/** A JSON reply with the app's security headers. Bodies are status/error shapes only, never secrets. */
export function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: securityHeaders("application/json", JSON_CSP),
	});
}

/** An HTML reply (manifest form, setup page). Callers pass the narrowest CSP their page needs. */
export function htmlResponse(body: string, status = 200, csp = JSON_CSP): Response {
	return new Response(body, {
		status,
		headers: securityHeaders("text/html; charset=utf-8", csp),
	});
}
