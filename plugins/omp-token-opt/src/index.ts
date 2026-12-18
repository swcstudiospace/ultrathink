import { createTokenOpt } from "./core.ts";
import { createOmpHost, ompCoreDeps, type PiLike } from "./host/omp.ts";

/** omp extension entry: the omp binding wired to the host-free core. */
export default function tokenOpt(pi: PiLike): void {
	// The real omp entrypoint can ask on a rewritten input; createOmpHost defaults to FULL_CAPABILITIES (askOnToolInputRewrite:true, F-14), stated here explicitly.
	createTokenOpt(createOmpHost(pi, { askOnToolInputRewrite: true }), ompCoreDeps());
}
