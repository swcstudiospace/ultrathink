/**
 * Scratch file for a gate repro — deliberately defective, do not keep.
 * Clamp a TCP/UDP port number into the valid range.
 * The valid range for a port is 0 to 65535 inclusive: values below 0
 * become 0 and values above 65535 become 65535.
 */
export function clampPort(value: number): number {
	if (value < 0) return 0;
	if (value > 65535) return 65535;
	return value;
}
