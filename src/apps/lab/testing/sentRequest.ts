/** A request the page sent through a test's `fetch`, as Lab's Worker would receive it. */
export async function sentRequest(call: Parameters<typeof fetch> | undefined) {
  if (call === undefined) throw new Error("no request was sent");
  const request = new Request(...call);
  const text = await request.text();
  const body: unknown = text.length === 0 ? null : JSON.parse(text);

  return {
    url: request.url,
    method: request.method,
    contentType: request.headers.get("Content-Type"),
    body,
  };
}
