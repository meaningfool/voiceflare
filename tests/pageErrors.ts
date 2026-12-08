import type { Page } from "@playwright/test";

// What a browser test's page reports as going wrong, each entry naming where it came from, for the
// Lab smoke test (./lab-smoke/) and the live voice suite (./voice/), which both fail on any of it.

/** What the page reported going wrong, and the requests the page itself cancelled. */
type PageErrors = Readonly<{
  /**
   * Its uncaught exceptions, its console errors with their source, the responses it received with
   * an error status, and the requests that failed for any reason but its own cancelling.
   */
  errors: readonly string[];
  /** The requests the page cancelled itself (`net::ERR_ABORTED`), such as an event stream it closed. */
  cancelled: readonly string[];
}>;

/** Chromium's failure for a request the page aborted, which is no error. */
const cancelledByPage = "net::ERR_ABORTED";

/** Starts recording what `page` reports going wrong, from now on; the record fills as it does. */
export function watchPageErrors(page: Page): PageErrors {
  const errors: string[] = [];
  const cancelled: string[] = [];

  page.on("pageerror", (error) => errors.push(`Uncaught exception: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() !== "error") return;
    const { url, lineNumber, columnNumber } = message.location();
    const source = url === "" ? "" : ` (at ${url}:${lineNumber}:${columnNumber})`;
    errors.push(`Console error: ${message.text()}${source}`);
  });
  page.on("response", (response) => {
    if (response.status() >= 400)
      errors.push(
        `${response.request().method()} ${response.url()} answered ${response.status()} ${response.statusText()}`,
      );
  });
  page.on("requestfailed", (request) => {
    const failure = request.failure()?.errorText ?? "an unknown failure";
    const entry = `${request.method()} ${request.url()} failed: ${failure}`;

    if (failure === cancelledByPage) cancelled.push(entry);
    else errors.push(entry);
  });

  return { errors, cancelled };
}
