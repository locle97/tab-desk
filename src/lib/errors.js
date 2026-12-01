// The error the AI code throws: a message for people and a short code for what to do about it.
export class AiError extends Error {
  constructor(message, code = 'other') { super(message); this.code = code; }
}
