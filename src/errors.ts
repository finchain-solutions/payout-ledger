export class LedgerError extends Error {
  status = 400;
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}
export class NotFound extends LedgerError { override status = 404; }
export class Conflict extends LedgerError { override status = 409; }
export class InsufficientFunds extends LedgerError { override status = 422; }
