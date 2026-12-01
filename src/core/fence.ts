/**
 * Cleaning outside text (thread titles, card labels, questions, last messages, check output) before it goes into a wake. A wake fences such
 * text in `<<<` ... `>>>` blocks labelled untrusted data; these keep it from closing a block early or putting a line of its own outside one.
 * A leaf module: the wake composers in core/, the engine and the adapters all import it.
 */

/**
 * One line with no angle brackets at all: outside text cannot close, or reassemble, the `<<<`/`>>>` block it travels in.
 * Every Unicode line break (CR, LF, VT, FF, NEL, LS, PS) reads as a newline.
 */
export const fenced = (s: string) => s.replace(/\s*[\r\n\v\f\u0085\u2028\u2029]+\s*/g, " ").replace(/[<>]/g, "");

/** A block body: the text keeps its lines and loses every angle bracket, so nothing in it can close or open a `<<<`/`>>>` block. */
export const blockBody = (s: string) => s.replace(/[<>]/g, "");
