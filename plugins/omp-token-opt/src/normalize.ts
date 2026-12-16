/**
 * normalizeOutput (default off, TOKEN_OPT_FF_NORMALIZE_OUTPUT): strips terminal control sequences from a tool result before the length cap.
 * Colour, cursor and hyperlink sequences carry nothing the model reads but cost tokens. CRLF becomes LF; a bare CR is left
 * untouched, so classic-Mac/CSV separators and progress-overwrite bytes are preserved verbatim rather than split into lines.
 * Nothing else is changed.
 */

// CSI (parameter bytes 0x30-0x3F, intermediates 0x20-0x2F, final 0x40-0x7E), OSC/DCS/APC string sequences ended by BEL or ST,
// aborted by a following ESC, or truncated at EOF, and other ESC sequences (charset selection, save/restore cursor). Aborted
// CSI/other sequences are consumed whole and any remaining lone ESC is stripped anywhere, so payload bytes never leak as text
// and no ESC survives to recombine with following text into a live sequence.
const ANSI =
	/\x1b\[[0-?]*[ -/]*(?:[@-~]|(?![ -~])|$)|\x1b[\]PX^_][^\x07\x1b]*(?:\x07|\x1b\\|(?=\x1b)|$)|\x1b[ -/]*(?:[0-~]|(?![ -~])|$)|\x1b/g;

export function normalizeOutput(text: string): string {
	return text.replace(ANSI, "").replace(/\r\n/g, "\n");
}
