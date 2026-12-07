// A provider's side connection on workerd, for the native HTTP tests
// (openaiRealtimeDriver.platform.test.ts): each upgrade opens the fake side connection, which
// answers any message with `sideband-after-acquisition` and closes when its caller does.
import { serveFakeRealtimeSideConnection } from "./testing/fakeSideConnection.ts";

export default {
  fetch() {
    const { response, provider } = serveFakeRealtimeSideConnection();
    provider.addEventListener("message", () => provider.send("sideband-after-acquisition"));
    provider.addEventListener("close", () => provider.close());

    return response;
  },
} satisfies ExportedHandler;
