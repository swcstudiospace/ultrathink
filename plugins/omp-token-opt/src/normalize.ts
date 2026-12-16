/**
 * normalizeOutput (default off, TOKEN_OPT_FF_NORMALIZE_OUTPUT): strips terminal control sequences from a tool result before the length cap.
 * Colour, cursor and hyperlink sequences carry nothing the model reads but cost tokens. Carriage returns become newlines, so an
 * overwritten progress frame is kept as its own line rather than dropped. Nothing else is changed.
 */

// CSI (parameter bytes 0x30-0x3F, intermediates 0x20-0x2F, final 0x40-0x7E), OSC/DCS/APC string sequences ended by BEL or ST,
// and other ESC sequences (charset selection, save/restore cursor).
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/]*[0-~]/g;

export function normalizeOutput(text: string): string {
	return text.replace(ANSI, "").replace(/\r\n?/g, "\n");
}
