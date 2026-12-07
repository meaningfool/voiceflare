/**
 * Lab's answer to one request: a response, or a function that makes it from the request when the
 * request comes.
 */
type LabReply = Response | ((request: Request) => Promise<Response>);

/**
 * A `fetch` for a page store under test, standing in for Lab's Worker at the network edge: it
 * answers the requests in order, each with the next of `replies`, and keeps every request it was
 * sent (read one with `sentRequest`). A request after the last reply fails.
 */
export function createFetchRecorder(...replies: readonly LabReply[]) {
  const calls: Parameters<typeof fetch>[] = [];
  const pending = [...replies];

  const fetchImpl: typeof fetch = async (...call) => {
    calls.push(call);
    const reply = pending.shift();

    if (reply === undefined) throw new Error("Lab received a request the test did not expect.");

    return reply instanceof Response ? reply : await reply(new Request(...call));
  };

  return { fetchImpl, calls };
}
