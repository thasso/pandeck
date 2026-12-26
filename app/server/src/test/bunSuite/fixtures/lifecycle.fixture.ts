import {
  afterEach,
  aroundEach,
  beforeEach,
  describe,
  expect,
  onTestFailed,
  onTestFinished,
  test,
} from "vitest";

const bodyFailure = () => {
  throw new Error("handler failed");
};

describe("setup hook", () => {
  beforeEach(() => {
    throw new Error("beforeEach control");
  });
  test("beforeEach", bodyFailure);
});

describe("teardown hook", () => {
  afterEach(() => {
    throw new Error("afterEach control");
  });
  test("afterEach plus body", bodyFailure);
  test("afterEach only", () => {
    expect(true).toBe(true);
  });
});

describe("around hook", () => {
  aroundEach(async (runTest) => {
    await runTest();
    throw new Error("aroundEach teardown control");
  });
  test("aroundEach teardown", bodyFailure);
});

describe("beforeEach cleanup", () => {
  beforeEach(() => () => {
    throw new Error("beforeEach cleanup control");
  });
  test("registered cleanup", bodyFailure);
});

test("onTestFinished", () => {
  onTestFinished(() => {
    throw new Error("onTestFinished control");
  });
  bodyFailure();
});

test("onTestFailed", () => {
  onTestFailed(() => {
    throw new Error("onTestFailed control");
  });
  bodyFailure();
});

test("post-body assertion check still counts as body", () => {
  expect.assertions(1);
});
