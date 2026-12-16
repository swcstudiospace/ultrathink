import { createTokenOpt } from "./core.ts";
import { createOmpHost, ompCoreDeps, type PiLike } from "./host/omp.ts";

/** omp extension entry: the omp binding wired to the host-free core. */
export default function tokenOpt(pi: PiLike): void {
	createTokenOpt(createOmpHost(pi), ompCoreDeps());
}
