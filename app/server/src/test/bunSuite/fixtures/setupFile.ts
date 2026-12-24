import { test, type TestAPI } from "vitest";

const fromSetup = test as TestAPI<{ resource: number }>;
fromSetup.override({
  resource: () => {
    throw new Error("setup file fixture setup failed");
  },
});
