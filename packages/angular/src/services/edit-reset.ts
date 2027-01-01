// Associate the input syntax with the immutable draft, so resets and
// replacement edits automatically invalidate the previous interpretation.
export const canonicalDrafts = new WeakSet<object>();

/** Read the path's reset signal from a numeric editor. */
export const OBSERVE_EDIT_RESET = Symbol.for('welltaut.angular.observeEditReset.v1');
