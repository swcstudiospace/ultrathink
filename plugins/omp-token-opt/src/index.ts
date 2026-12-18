import { createTokenOpt } from "./core.ts";
import { createOmpHost, ompCoreDeps, type PiLike } from "./host/omp.ts";

/** omp extension entry: the omp binding wired to the host-free core. */
export default function tokenOpt(pi: PiLike): void {
	// The real omp entrypoint can ask on a rewritten input, so it opts in explicitly (createOmpHost defaults to cannot-ask, F-8).
	createTokenOpt(createOmpHost(pi, { askOnToolInputRewrite: true }), ompCoreDeps());
}
