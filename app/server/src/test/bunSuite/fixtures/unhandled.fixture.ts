import { test } from "vitest";

test("unhandled control body passes", async () => {
  void Promise.reject(new Error("unhandled control"));
  await new Promise((resolve) => setTimeout(resolve, 20));
});
