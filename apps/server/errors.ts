export class HttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

export function required<T>(value: T | undefined, message = '找不到这项内容。'): T {
  if (value === undefined) throw new HttpError(404, message);
  return value;
}
