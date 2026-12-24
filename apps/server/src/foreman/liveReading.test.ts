import { describe, expect, it } from "vite-plus/test";
import { liveReading } from "./liveReading.ts";

function setup() {
  let time = 0;
  const loads: { resolve: (value: string) => void; reject: (error: Error) => void }[] = [];
  const reading = liveReading(
    () => new Promise<string>((resolve, reject) => loads.push({ resolve, reject })),
    { ttl: 10, maxAge: 100, now: () => time },
  );
  return {
    reading,
    loads,
    at: (value: number) => {
      time = value;
    },
  };
}
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("live readings", () => {
  it("answers with the last value while one slow refresh runs behind it", async () => {
    const { reading, loads, at } = setup();
    expect(reading.peek()).toEqual({ value: undefined, at: null, refreshing: true });
    loads[0]!.resolve("a");
    await settle();
    expect(reading.peek()).toEqual({ value: "a", at: 0, refreshing: false });
    at(20);
    expect(reading.peek()).toEqual({ value: "a", at: 0, refreshing: true });
    at(60);
    expect(reading.peek()).toMatchObject({ value: "a", refreshing: true });
    expect(loads).toHaveLength(2);
    loads[1]!.resolve("b");
    await settle();
    expect(reading.peek()).toEqual({ value: "b", at: 60, refreshing: false });
  });
  it("keeps a value through failures, but not once it is too old to trust", async () => {
    const { reading, loads, at } = setup();
    reading.peek();
    loads[0]!.resolve("a");
    await settle();
    at(50);
    reading.peek();
    loads[1]!.reject(new Error("offline"));
    await settle();
    expect(reading.peek()).toMatchObject({ value: "a", refreshing: false });
    at(101);
    expect(reading.peek()).toMatchObject({ value: undefined, at: null, refreshing: true });
  });
  it("never shows a read that began before a change", async () => {
    const { reading, loads } = setup();
    reading.peek();
    const renewed = reading.renew();
    loads[0]!.resolve("before");
    await settle();
    expect(reading.peek().value).toBeUndefined();
    loads[1]!.resolve("after");
    await renewed;
    expect(reading.peek().value).toBe("after");
  });
  it("limits how long the first look waits", async () => {
    const { reading, loads } = setup();
    expect(await reading.soon(5)).toMatchObject({ value: undefined, refreshing: true });
    const next = reading.soon(1000);
    loads[0]!.resolve("a");
    expect((await next).value).toBe("a");
  });
  it("gives the scheduler a current value rather than an old one", async () => {
    const { reading, loads, at } = setup();
    const first = reading.current();
    loads[0]!.resolve("a");
    expect(await first).toBe("a");
    expect(await reading.current()).toBe("a");
    at(20);
    const second = reading.current();
    loads[1]!.resolve("b");
    expect(await second).toBe("b");
  });
});
