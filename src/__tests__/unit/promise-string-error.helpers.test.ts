import { errorMessage } from "shared/helpers/error.helpers";
import { forEachSequential, someSequential } from "shared/helpers/promise.helpers";
import { compareCodeUnits } from "shared/helpers/string.helpers";

describe("forEachSequential", () => {
    it("calls fn for each item in order, each after the previous one resolved", async () => {
        const events: string[] = [];
        await forEachSequential([1, 2, 3], async item => {
            events.push(`start ${item}`);
            await new Promise(resolve => { setTimeout(resolve, 4 - item); });
            events.push(`end ${item}`);
        });
        expect(events).toEqual(["start 1", "end 1", "start 2", "end 2", "start 3", "end 3"]);
    });

    it("rejects with the first error and skips the items after it", async () => {
        const seen: number[] = [];
        await expect(forEachSequential([1, 2, 3], item => {
            seen.push(item);
            return item === 2 ? Promise.reject(new Error("two")) : Promise.resolve();
        })).rejects.toThrow("two");
        expect(seen).toEqual([1, 2]);
    });
});

describe("someSequential", () => {
    it("tests one item at a time and stops at the first true", async () => {
        const seen: number[] = [];
        const test = (item: number) => {
            seen.push(item);
            return Promise.resolve(item > 1);
        };
        expect(await someSequential([1, 2, 3], test)).toBe(true);
        expect(seen).toEqual([1, 2]);
        expect(await someSequential([], test)).toBe(false);
        expect(await someSequential([0, 1], test)).toBe(false);
    });

    it("rejects with the error of a test", async () => {
        await expect(someSequential([1], () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    });
});

describe("compareCodeUnits", () => {
    it("sorts like sort() without a compare function", () => {
        // Upper case before lower case, unlike localeCompare
        expect(["b", "Z", "a", "é", "B", "", "a"].sort(compareCodeUnits)).toEqual(["", "B", "Z", "a", "a", "b", "é"]);
    });
});

describe("errorMessage", () => {
    it("is the message of an error, or the value itself", () => {
        expect(errorMessage(new TypeError("bad"))).toBe("bad");
        expect(errorMessage({ message: "from IPC", code: "X" })).toBe("from IPC");
        expect(errorMessage("text")).toBe("text");
        expect(errorMessage(42)).toBe("42");
        expect(errorMessage(undefined)).toBe("undefined");
        expect(errorMessage(null)).toBe("null");
    });

    it("shows an object without a message as JSON, not [object Object]", () => {
        expect(errorMessage({ code: "BS_ARM64_X" })).toBe("{\"code\":\"BS_ARM64_X\"}");
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        expect(errorMessage(circular)).toBe("[object Object]");
    });
});
