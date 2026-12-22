import { mountConfiguredDirectRunner, mountConfiguredInterviewLab } from "./apps/lab/main";
import { mountNotFound } from "./shared/browser/notFound";

const appRoot = document.querySelector<HTMLDivElement>("#app");

if (appRoot === null) {
  throw new Error("Missing app root");
}

if (window.location.pathname === "/") {
  // `/?mode=direct` is Lab's direct runner, on the same page and origin: no route of its own.
  if (new URLSearchParams(window.location.search).get("mode") === "direct")
    mountConfiguredDirectRunner(appRoot);
  else mountConfiguredInterviewLab(appRoot);
} else {
  mountNotFound(appRoot, "Interview Lab");
}
