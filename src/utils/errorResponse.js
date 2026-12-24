/**
 * F-10: builds the client-facing error body for Express's terminal error
 * handler. Internal exception messages, stack traces, PostgreSQL error codes
 * and any `err` fields must never reach the client — not even when
 * NODE_ENV=development. Full details are logged server-side by
 * createErrorLogger before this runs.
 */
export const formatErrorResponse = (err) => {
  const rawStatus = Number(err?.status ?? err?.statusCode);
  const status =
    Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599
      ? rawStatus
      : 500;

  if (status >= 500) {
    return {
      status,
      body: { success: false, message: 'Internal Server Error' },
    };
  }

  return {
    status,
    body: { success: false, message: 'Bad Request' },
  };
};
