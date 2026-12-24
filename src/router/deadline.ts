// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (C) 2026 SWC Studio
/** Race a promise against a deadline; a hanging provider counts as failed. */
export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
	return new Promise<T>((resolvePromise, rejectPromise) => {
		const timer = setTimeout(() => rejectPromise(new Error("classifier provider timed out")), ms);
		p.then(
			(v) => {
				clearTimeout(timer);
				resolvePromise(v);
			},
			(e) => {
				clearTimeout(timer);
				rejectPromise(e);
			},
		);
	});
}
