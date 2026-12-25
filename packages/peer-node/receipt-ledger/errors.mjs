export class LedgerError extends Error {
  constructor(code, message, status = 400, details = null) {
    super(message)
    this.name = 'LedgerError'
    this.code = code
    this.status = status
    if (details !== null) this.details = details
  }
}

export function assertLedger(condition, code, message, status = 400, details = null) {
  if (!condition) throw new LedgerError(code, message, status, details)
}
